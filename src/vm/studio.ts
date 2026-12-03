/**
 * Studio：与 React 无关的调试台控制器（可在 Node 测试中直接驱动）。
 *
 * 关键并发/语义保证：
 *  1. 编辑稿与已装载程序分离：loadSource 成功才替换 program/machine；
 *     装载失败只更新错误列表，当前执行不受影响。
 *  2. 代次令牌 generation + runToken：每次装载/重置都令旧异步运行循环失效，
 *     旧循环在每个指令边界检查令牌后退出，绝不可能推进新装载的程序
 *     （“旧运行回调不得推进新装载程序”）。
 *  3. 断点在“执行目标指令之前”暂停；从断点暂停点“继续”时，设置一次性
 *     bypassPc 绕过本次刚停的断点，该指令执行后立即清除，下一轮再次到达
 *     同一 PC（循环回边）时正常命中——不会永远停原处，也不会漏掉循环再到达。
 *  4. 连续运行带指令数预算；耗尽只进入 budget 暂停，不等于 HALT 或死循环证明。
 *  5. 两条执行路径共用 engine.applyDecoded 原子核心，逐条指令提交状态。
 */
import { compileBlocks, CompiledProgram } from './blocks';
import { runBenchmark, BenchResult } from './benchmark';
import { assemble } from './assembler';
import {
  createInitialMachine,
  stepCompiled,
  stepDecode,
} from './engine';
import {
  HistoryCorruptionError,
  HistorySegment,
  HistoryStorageMode,
  HistoryView,
  NewWatchSpec,
  PatchEditInput,
  WatchHit,
} from './history';
import { DEFAULT_PRESET } from './presets';
import {
  createSessionRecord,
  deleteSession,
  getAllSessions,
  getSession,
  putSession,
  sanitizeMachine,
  SavedSessionMeta,
  SavedSessionRecord,
} from './storage';
import {
  DebugState,
  EngineMode,
  LoadedProgram,
  MachineState,
  PauseReason,
  RegIndex,
  SourceError,
  StepResult,
  TraceEvent,
} from './types';
import { clampInt, sleep, yieldToUi } from './util';

const EVENT_CAP = 400;
export const DEFAULT_BUDGET = 20000;
export const DEFAULT_SPEED_MS = 20;

export interface Notice {
  kind: 'info' | 'success' | 'error';
  text: string;
  nonce: number;
}

export interface StudioSnapshot {
  version: number;
  program: LoadedProgram | null;
  programName: string;
  loadErrors: SourceError[];
  machine: MachineState;
  debug: DebugState;
  breakpointLines: number[];
  mode: EngineMode;
  speedMs: number;
  budget: number;
  events: TraceEvent[];
  selectedAddr: number | null;
  bench: BenchResult | null;
  benchRunning: boolean;
  saves: SavedSessionMeta[];
  savesLoaded: boolean;
  notice: Notice | null;
  /** 反向调试历史视图模型（分支树/步骤位置/观察/统计/损坏标记） */
  historyView: HistoryView | null;
}

function initialSnapshot(): StudioSnapshot {
  return {
    version: 0,
    program: null,
    programName: DEFAULT_PRESET.name,
    loadErrors: [],
    machine: createInitialMachine(),
    debug: { status: 'ready', reason: null },
    breakpointLines: [],
    mode: 'decode',
    speedMs: DEFAULT_SPEED_MS,
    budget: DEFAULT_BUDGET,
    events: [],
    selectedAddr: null,
    bench: null,
    benchRunning: false,
    saves: [],
    savesLoaded: false,
    notice: null,
    historyView: null,
  };
}

export type Unsubscribe = () => void;

export class Studio {
  snap: StudioSnapshot = initialSnapshot();

  private listeners = new Set<() => void>();
  private bpLines = new Set<number>();
  private compiled: CompiledProgram | null = null;

  /**
   * 反向调试历史段（与当前装载映像绑定）。
   * 每次成功提交的指令都写入；回退/跳转/补丁/分支都通过它重建状态。
   */
  history: HistorySegment | null = null;
  /** 历史保存策略（跨装载保留为用户设置；新段生效） */
  private historyMode: HistoryStorageMode = 'delta';
  private historyInterval = 64;

  /** 装载代次：每次成功/失败的装载尝试与重置都会 +1，旧循环据此退出。 */
  private generation = 0;
  /** 运行令牌：每次启动运行 +1；装载/重置也 +1 以取消在途循环。 */
  private runToken = 0;
  private cancelRequested = false;
  /** 从断点继续时一次性绕过的 PC。 */
  private bypassPc: number | null = null;
  private noticeNonce = 0;

  constructor() {
    // 启动即装载题目回绕用例，打开页面即可单步/运行
    this.loadSource(DEFAULT_PRESET.source, DEFAULT_PRESET.name);
  }

  subscribe(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.snap = {
      ...this.snap,
      version: this.snap.version + 1,
      historyView: this.history ? this.history.describe() : this.snap.historyView,
    };
    this.listeners.forEach((l) => l());
  }

  /** 对外可见的提示入口（面板表单校验等使用）；内部动作也走这里。 */
  notify(kind: Notice['kind'], text: string): void {
    this.noticeNonce += 1;
    this.snap = { ...this.snap, notice: { kind, text, nonce: this.noticeNonce } };
    this.emit();
  }

  clearNotice(): void {
    if (this.snap.notice) {
      this.snap = { ...this.snap, notice: null };
      this.emit();
    }
  }

  // ---- 装载 / 重置 -------------------------------------------------------

  /**
   * 装载编辑稿。成功才替换只读程序并把机器态重置为装载初态（全零、PC=0），
   * 同时递增代次/令牌终止任何在途运行；失败仅记录行号错误，
   * 当前已装载程序、机器态乃至正在运行的循环都原样保留
   * （“编辑未装载不改变当前执行”）。
   */
  loadSource(source: string, name?: string): { ok: boolean; errors?: SourceError[]; program?: LoadedProgram } {
    // 先做装载前校验：失败时不触碰任何执行态与运行令牌
    const result = assemble(source, name ?? this.snap.programName);
    if (!result.ok) {
      this.snap = { ...this.snap, loadErrors: result.errors };
      this.emit();
      return { ok: false, errors: result.errors };
    }

    // 装载成功：让任何在途运行/旧回调立即失效，旧块随旧程序被丢弃
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;

    const program = result.program;
    this.compiled = compileBlocks(program);
    // 历史段绑定本次装载映像与初态：重装另开记录，旧分支/旧步骤号不套到新程序
    this.history = new HistorySegment(program, {
      mode: this.historyMode,
      interval: this.historyInterval,
    });
    this.snap = {
      ...this.snap,
      program,
      programName: program.name,
      loadErrors: [],
      machine: createInitialMachine(),
      debug: { status: 'ready', reason: null },
      events: [],
      breakpointLines: [...this.bpLines].sort((a, b) => a - b),
      bench: null,
      benchRunning: false,
      historyView: this.history.describe(),
    };
    this.emit();
    return { ok: true, program };
  }

  /** 重置回“装载初态”：保留程序、断点与设置，机器态全零、PC=0；历史另开一段。 */
  reset(): void {
    if (!this.snap.program) return;
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;
    this.history = new HistorySegment(this.snap.program, {
      mode: this.historyMode,
      interval: this.historyInterval,
    });
    this.snap = {
      ...this.snap,
      machine: createInitialMachine(),
      debug: { status: 'ready', reason: null },
      events: [],
      historyView: this.history.describe(),
    };
    this.emit();
  }

  // ---- 断点 / 设置 -------------------------------------------------------

  toggleBreakpoint(line: number): void {
    if (this.bpLines.has(line)) this.bpLines.delete(line);
    else this.bpLines.add(line);
    this.snap = { ...this.snap, breakpointLines: [...this.bpLines].sort((a, b) => a - b) };
    this.emit();
  }

  setMode(mode: EngineMode): void {
    if (this.snap.mode === mode) return;
    this.snap = { ...this.snap, mode };
    this.emit();
  }

  setSpeedMs(ms: number): void {
    this.snap = { ...this.snap, speedMs: clampInt(ms, 0, 200) };
    this.emit();
  }

  setBudget(n: number): void {
    this.snap = { ...this.snap, budget: clampInt(n, 1, 1_000_000) };
    this.emit();
  }

  selectAddr(addr: number | null): void {
    this.snap = { ...this.snap, selectedAddr: addr };
    this.emit();
  }

  // ---- 反向调试（时间旅行：回退 / 跳转 / 重放 / 观察 / 分支补丁） ------------

  /** 把一条已提交指令写入历史；校验/损坏时把工作台切到历史错误并返回 false。 */
  private recordHistory(result: StepResult): boolean {
    if (!this.history) return true;
    try {
      this.history.recordStep(result);
      return true;
    } catch (e) {
      this.handleHistoryFailure(e);
      return false;
    }
  }

  /** 历史校验失败：标记损坏、进入 history 错误暂停，绝不以近似状态继续。 */
  private handleHistoryFailure(e: unknown): void {
    const detail =
      e instanceof HistoryCorruptionError
        ? e.message
        : `反向历史操作失败：${e instanceof Error ? e.message : String(e)}`;
    this.snap = {
      ...this.snap,
      debug: { status: 'error', reason: { kind: 'history', detail } },
    };
    this.notify('error', detail);
  }

  /** 把历史导航得到的机器态同步到工作台；HALT 视图映射为 halted，其余为反向暂停。 */
  private syncHistoryMachine(machine: MachineState, kind: 'reverse' | 'patch'): void {
    const pos = this.history?.describe().position ?? null;
    const reason: PauseReason = machine.halted
      ? { kind: 'halt', line: pos?.line, pc: pos?.pc ?? machine.pc, seq: pos?.seq }
      : { kind, pc: machine.pc, line: pos?.line, seq: pos?.seq };
    this.snap = {
      ...this.snap,
      machine,
      debug: machine.halted ? { status: 'halted', reason } : { status: 'paused', reason },
    };
    this.emit();
  }

  /** 回一步：用本步记录的旧值逆推到上一已记录步骤（HALT 也可回退）。 */
  historyBack(): void {
    if (!this.history || this.snap.debug.status === 'running') return;
    try {
      const r = this.history.back();
      if (!r) {
        this.notify('info', '已经回到装载初态（步骤 #0），不能再回退。');
        return;
      }
      this.syncHistoryMachine(r.machine, 'reverse');
    } catch (e) {
      this.handleHistoryFailure(e);
    }
  }

  /** 向前一步：沿当前分支已记录路径增量重放到下一节点并校验摘要。 */
  historyForward(): void {
    if (!this.history || this.snap.debug.status === 'running') return;
    try {
      const r = this.history.forward();
      if (!r) {
        this.notify('info', '已经是当前分支的最新记录；可“重放到最新”，或直接单步/运行从当前态继续。');
        return;
      }
      this.syncHistoryMachine(r.machine, 'reverse');
    } catch (e) {
      this.handleHistoryFailure(e);
    }
  }

  /** 向前重放到当前分支头部，返回推进的节点数。 */
  historyReplayToHead(): number {
    if (!this.history || this.snap.debug.status === 'running') return 0;
    try {
      const r = this.history.replayToHead();
      this.syncHistoryMachine(r.machine, 'reverse');
      this.notify('success', `向前重放完成：沿已记录路径推进 ${r.advanced} 个节点，逐节点摘要校验通过。`);
      return r.advanced;
    } catch (e) {
      this.handleHistoryFailure(e);
      return 0;
    }
  }

  /** 跳到当前分支路径上的指定连续步骤号。 */
  historySeek(seq: number): void {
    if (!this.history || this.snap.debug.status === 'running') return;
    try {
      const r = this.history.seekSeq(seq);
      this.syncHistoryMachine(r.machine, 'reverse');
    } catch (e) {
      if (e instanceof HistoryCorruptionError) this.handleHistoryFailure(e);
      else this.notify('error', e instanceof Error ? e.message : String(e));
    }
  }

  /** 精确跳到某个历史节点（观察命中跳转）。 */
  historySeekNode(nodeId: string): void {
    if (!this.history || this.snap.debug.status === 'running') return;
    try {
      const r = this.history.seekNode(nodeId);
      this.syncHistoryMachine(r.machine, 'reverse');
    } catch (e) {
      if (e instanceof HistoryCorruptionError) this.handleHistoryFailure(e);
      else this.notify('error', e instanceof Error ? e.message : String(e));
    }
  }

  /** 在分支树中切换查看某分支头部（旧未来只读可比较）。 */
  historyViewBranch(branchId: string): void {
    if (!this.history || this.snap.debug.status === 'running') return;
    try {
      const r = this.history.viewBranchHead(branchId);
      this.syncHistoryMachine(r.machine, 'reverse');
    } catch (e) {
      if (e instanceof HistoryCorruptionError) this.handleHistoryFailure(e);
      else this.notify('error', e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * 回退后修改寄存器/内存：记录显式补丁步骤并开新分支。
   * 旧分支未来保持只读；之后的单步/运行从补丁态开始，仍受预算与断点约束。
   */
  historyApplyPatch(inputs: PatchEditInput[]): void {
    if (!this.history || this.snap.debug.status === 'running') return;
    try {
      const r = this.history.applyPatch(inputs);
      this.syncHistoryMachine(r.machine, 'patch');
      this.notify(
        'success',
        `已记录「${r.node.patch?.label ?? '调试补丁'}」并开启新分支「${r.branch.name}」；旧分支未来只读保留可比较，重新执行将从补丁后的当前态开始。`,
      );
    } catch (e) {
      if (e instanceof HistoryCorruptionError) this.handleHistoryFailure(e);
      else this.notify('error', e instanceof Error ? e.message : String(e));
    }
  }

  /** 删除分支子树并回收独占检查点；共享检查点的其他分支不受影响。 */
  historyDeleteBranch(branchId: string): void {
    if (!this.history) return;
    try {
      const r = this.history.deleteBranch(branchId);
      if (r.machine) this.syncHistoryMachine(r.machine, 'reverse');
      else this.emit();
      this.notify(
        'info',
        `已删除分支 ${r.deleted.join('、')}，回收 ${r.removedCheckpoints} 个独占检查点；仍被其他分支共享的检查点已保留。`,
      );
    } catch (e) {
      this.notify('error', e instanceof Error ? e.message : String(e));
    }
  }

  /** 切换历史保存策略（仅影响之后记录的节点；已有节点载荷不变）。 */
  historySetStorageMode(mode: HistoryStorageMode, interval?: number): void {
    this.historyMode = mode;
    if (interval !== undefined) this.historyInterval = clampInt(interval, 1, 100_000);
    this.history?.setStorageMode(mode, this.historyInterval);
    this.emit();
  }

  /** 按地址找上一次实际 STORE 写入（含同值写）。 */
  historyLastWrite(addr: number): WatchHit | null {
    return this.history?.findLastWrite(addr) ?? null;
  }

  /** 列出某地址的全部 STORE 写入（时间正序，含同值写）。 */
  historyListWrites(addr: number): WatchHit[] {
    return this.history?.listWrites(addr) ?? [];
  }

  /** 按地址找上一次值改变（跳过同值写）。 */
  historyLastMemChange(addr: number): WatchHit | null {
    return this.history?.findLastMemChange(addr) ?? null;
  }

  /** 条件观察：寄存器等于常量的最近命中步。 */
  historyLastRegConst(reg: number, value: number): WatchHit | null {
    return this.history?.findLastRegConst(reg as RegIndex, value) ?? null;
  }

  historyAddWatch(spec: NewWatchSpec): void {
    if (!this.history) return;
    try {
      this.history.addWatch(spec);
      this.emit();
    } catch (e) {
      this.notify('error', e instanceof Error ? e.message : String(e));
    }
  }

  historyRemoveWatch(id: string): void {
    this.history?.removeWatch(id);
    this.emit();
  }

  historyCheckWatch(id: string): WatchHit | null {
    if (!this.history) return null;
    try {
      const hit = this.history.checkWatch(id);
      this.emit();
      return hit;
    } catch (e) {
      this.notify('error', e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  /** 全路径重放校验；通过/失败都给出真实结论。 */
  historyVerify(): boolean {
    if (!this.history) return false;
    try {
      const r = this.history.verifyFullLineage();
      this.notify('success', `历史完整性校验通过：沿当前分支重放/应用 ${r.checked} 个节点（终态 ${r.finalSteps} 步），摘要与 STORE 旧值全部吻合。`);
      return true;
    } catch (e) {
      this.handleHistoryFailure(e);
      return false;
    }
  }

  // ---- 单步（永远走逐条参考解码，解释最完整） ------------------------------

  stepOnce(): void {
    const program = this.snap.program;
    if (!program) return;
    if (this.snap.debug.status === 'running') return;
    if (this.snap.debug.status === 'halted' || this.snap.debug.status === 'error') return;

    // 手动单步不消费断点绕过令牌；下一次 Continue 重新按断点检测
    this.bypassPc = null;
    const result = stepDecode(program, this.snap.machine);
    const events = appendEvent(this.snap.events, result.event);

    if (result.kind === 'fetch') {
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events,
        debug: { status: 'error', reason: { kind: 'fetch', pc: result.machine.pc, length: program.instructions.length } },
      };
    } else {
      // 成功提交的指令进入反向历史（回退过则自动 fork 新分支）；损坏则停止
      if (!this.recordHistory(result)) return;
      if (result.machine.halted) {
        this.snap = {
          ...this.snap,
          machine: result.machine,
          events,
          debug: { status: 'halted', reason: { kind: 'halt', line: result.event.line, pc: result.event.pc, seq: result.machine.steps } },
        };
      } else {
        this.snap = {
          ...this.snap,
          machine: result.machine,
          events,
          debug: { status: 'paused', reason: { kind: 'step', line: result.event.line, pc: result.event.pc, seq: result.machine.steps } },
        };
      }
    }
    this.emit();
  }

  // ---- 连续运行（Run / Continue 同一个入口） ------------------------------

  /** 请求暂停：循环在下一条指令边界停下，当前指令已原子提交。 */
  requestPause(): void {
    if (this.snap.debug.status === 'running') {
      this.cancelRequested = true;
    }
  }

  async run(): Promise<void> {
    const program = this.snap.program;
    if (!program) return;
    if (this.snap.debug.status === 'running') return;
    if (this.snap.debug.status === 'halted' || this.snap.debug.status === 'error') return;

    // 若当前停在断点上，Continue 必须绕过“本次刚停的那个 PC”一次
    if (this.snap.debug.reason?.kind === 'breakpoint') {
      this.bypassPc = this.snap.machine.pc;
    } else {
      this.bypassPc = null;
    }

    const gen = this.generation;
    const myToken = ++this.runToken;
    this.cancelRequested = false;
    const budget = clampInt(this.snap.budget, 1, 1_000_000);

    this.snap = { ...this.snap, debug: { status: 'running', reason: null } };
    this.emit();

    let remaining = budget;

    for (;;) {
      // 令牌/代次检查：装载新程序、重置或新一轮运行都会使本循环退出
      if (gen !== this.generation || myToken !== this.runToken) return;

      if (this.cancelRequested) {
        this.snap = { ...this.snap, debug: { status: 'paused', reason: { kind: 'user' } } };
        this.emit();
        return;
      }

      const machine = this.snap.machine;
      const pc = machine.pc;
      const length = program.instructions.length;

      // 取指越界：进入取指错误暂停，不改变机器态（stepDecode 的 fetch 分支不提交状态）
      if (pc < 0 || pc >= length) {
        const result = stepDecode(program, machine);
        this.snap = {
          ...this.snap,
          machine: result.machine,
          events: appendEvent(this.snap.events, result.event),
          debug: { status: 'error', reason: { kind: 'fetch', pc, length } },
        };
        this.emit();
        return;
      }

      // 断点门：在目标指令执行前暂停
      const line = program.instructions[pc].line;
      if (this.bpLines.has(line) && this.bypassPc !== pc) {
        this.bypassPc = null;
        this.snap = {
          ...this.snap,
          debug: { status: 'paused', reason: { kind: 'breakpoint', line, pc } },
        };
        this.emit();
        return;
      }
      // 一次性绕过已消费
      this.bypassPc = null;

      // 执行一条指令：按当前引擎选择解码路径或块编译路径，核心原子转移相同
      const result =
        this.snap.mode === 'blocks' && this.compiled
          ? stepCompiled(this.compiled, this.snap.machine)
          : stepDecode(program, this.snap.machine);

      if (result.kind === 'fetch') {
        this.snap = {
          ...this.snap,
          machine: result.machine,
          events: appendEvent(this.snap.events, result.event),
          debug: { status: 'error', reason: { kind: 'fetch', pc: result.machine.pc, length } },
        };
        this.emit();
        return;
      }

      // 成功提交即写入反向历史；若当前停在回退位置，历史段自动 fork 新分支。
      // 新分支续跑仍走同一个循环，断点门与本轮预算照常生效。
      if (!this.recordHistory(result)) return;

      remaining -= 1;
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events: appendEvent(this.snap.events, result.event),
      };
      this.emit();

      if (result.machine.halted) {
        this.snap = {
          ...this.snap,
          debug: {
            status: 'halted',
            reason: { kind: 'halt', line: result.event.line, pc: result.event.pc, seq: result.machine.steps },
          },
        };
        this.emit();
        return;
      }

      if (remaining <= 0) {
        // 预算耗尽只是暂停：不代表 HALT，也不证明死循环
        this.snap = {
          ...this.snap,
          debug: { status: 'paused', reason: { kind: 'budget', budget, pc: result.machine.pc } },
        };
        this.emit();
        return;
      }

      // 速度控制；极速模式下每 64 条让出一次事件循环，保证取消/UI 可响应
      const delay = this.snap.speedMs;
      if (delay > 0) {
        await sleep(delay);
      } else if ((result.machine.steps & 63) === 0) {
        await yieldToUi();
      }
    }
  }

  // ---- 性能基准 ----------------------------------------------------------

  async runBenchmark(): Promise<BenchResult | null> {
    const program = this.snap.program;
    if (!program || this.snap.benchRunning) return null;
    const gen = this.generation;
    this.snap = { ...this.snap, benchRunning: true };
    this.emit();
    await yieldToUi(); // 让“基准运行中”状态先绘制
    try {
      const result = runBenchmark(program, 24);
      if (gen !== this.generation) return result; // 期间已装载/重置，结果不覆盖新工作台
      this.snap = { ...this.snap, bench: result, benchRunning: false };
      this.emit();
      return result;
    } catch (e) {
      if (gen === this.generation) {
        this.snap = { ...this.snap, benchRunning: false };
        this.notify('error', `基准运行失败：${(e as Error).message}`);
      }
      return null;
    }
  }

  // ---- IndexedDB 存档 / 恢复 ---------------------------------------------

  async refreshSaves(): Promise<void> {
    try {
      const all = await getAllSessions();
      this.snap = { ...this.snap, saves: all.map(toMeta), savesLoaded: true };
      this.emit();
    } catch (e) {
      this.snap = { ...this.snap, savesLoaded: true };
      this.notify('error', `读取 IndexedDB 存档失败：${(e as Error).message}`);
    }
  }

  async saveCurrent(name: string): Promise<SavedSessionRecord | null> {
    const program = this.snap.program;
    if (!program) {
      this.notify('error', '当前没有已装载程序，无法保存。');
      return null;
    }
    const record = createSessionRecord({
      name: name.trim() || this.snap.programName,
      programId: program.id,
      sourceHash: program.sourceHash,
      source: program.source,
      programName: this.snap.programName,
      breakpoints: [...this.bpLines].sort((a, b) => a - b),
      mode: this.snap.mode,
      speedMs: this.snap.speedMs,
      budget: this.snap.budget,
      steps: this.snap.machine.steps,
      machine: this.snap.machine,
      debug: this.snap.debug,
      history: this.history ? this.history.toJSON() : null,
    });
    try {
      await putSession(record);
      await this.refreshSaves();
      this.notify('success', `已保存存档“${record.name}”（程序身份 ${program.id}，已执行 ${record.machine.steps} 条）。`);
      return record;
    } catch (e) {
      this.notify('error', `保存失败：${(e as Error).message}`);
      return null;
    }
  }

  /**
   * 恢复存档：先取回记录，再用存档源码重新汇编（程序身份校验），
   * 然后回填完整机器态与调试态；装载代次 +1 会终止任何旧运行回调。
   */
  async restoreSession(id: string): Promise<SavedSessionRecord | null> {
    let record: SavedSessionRecord | undefined;
    try {
      record = await getSession(id);
    } catch (e) {
      this.notify('error', `读取存档失败：${(e as Error).message}`);
      return null;
    }
    if (!record) {
      this.notify('error', '存档不存在或已被删除。');
      return null;
    }

    const assembled = assemble(record.source, record.programName);
    if (!assembled.ok) {
      this.notify('error', `存档中的程序无法重新装载：第 ${assembled.errors[0]?.line ?? '?'} 行 ${assembled.errors[0]?.message ?? ''}`);
      return null;
    }
    if (assembled.program.id !== record.programId || assembled.program.sourceHash !== record.sourceHash) {
      this.notify('error', '程序身份校验失败：存档源码指纹与记录不一致，已拒绝恢复。');
      return null;
    }

    // loadSource 会使旧循环失效并建立绑定本程序的空历史段；随后用存档历史/机器态覆盖
    this.loadSource(record.source, record.programName);
    const restoredMachine = sanitizeMachine(record.machine, assembled.program.instructions.length);
    let machine: MachineState = restoredMachine ?? createInitialMachine();

    let historyCorrupt = false;
    let historyMessage = '';
    if (record.history) {
      try {
        const seg = HistorySegment.fromJSON(record.history, assembled.program);
        this.history = seg;
        if (seg.corruption) {
          // 结构/摘要校验已发现损坏：保留存档机器态，但历史段标记损坏并停止历史调试
          historyCorrupt = true;
          historyMessage = seg.corruption.reason;
        } else {
          // 按保存的回退位置重建机器态（内含检查点/重放校验），与存档机器态同源
          machine = seg.restoreViewMachine();
        }
      } catch (e) {
        historyCorrupt = true;
        historyMessage = e instanceof Error ? e.message : String(e);
        this.history = new HistorySegment(assembled.program, {
          mode: this.historyMode,
          interval: this.historyInterval,
        });
      }
    } else if (this.history) {
      // 旧版存档没有历史段：用存档完整机器态播种一个恢复锚点，保证后续回退/单步自洽
      this.history.adoptRestoredMachine(machine);
    }

    // 存档时若恰好在运行态（快照瞬间），恢复后转为“已恢复暂停”，由用户决定继续
    const debug: DebugState = historyCorrupt
      ? { status: 'error', reason: { kind: 'history', detail: historyMessage } }
      : record.debug && record.debug.status === 'running'
        ? { status: 'paused', reason: { kind: 'restored' } }
        : record.debug && record.debug.status
          ? record.debug
          : { status: 'ready', reason: null };

    this.bpLines = new Set((record.breakpoints ?? []).filter((l) => Number.isInteger(l) && l > 0));
    this.snap = {
      ...this.snap,
      machine,
      debug,
      breakpointLines: [...this.bpLines].sort((a, b) => a - b),
      mode: record.mode === 'blocks' ? 'blocks' : 'decode',
      speedMs: clampInt(record.speedMs ?? DEFAULT_SPEED_MS, 0, 200),
      budget: clampInt(record.budget ?? DEFAULT_BUDGET, 1, 1_000_000),
      events: [],
      notice: null,
      historyView: this.history?.describe() ?? null,
    };
    this.emit();
    if (historyCorrupt) {
      this.notify(
        'error',
        `存档“${record.name}”的反向历史校验失败：${historyMessage}。机器态已恢复，但反向调试已停止；请重置或重新装载后重建历史。`,
      );
    } else {
      this.notify(
        'success',
        `已恢复存档“${record.name}”：PC=${machine.pc}，已执行 ${machine.steps} 条；分支树、调试补丁、观察命中与回退位置已还原，可继续反向调试或单步/运行。`,
      );
    }
    return record;
  }

  async removeSession(id: string): Promise<void> {
    try {
      await deleteSession(id);
      await this.refreshSaves();
      this.notify('info', '存档已删除。');
    } catch (e) {
      this.notify('error', `删除存档失败：${(e as Error).message}`);
    }
  }
}

function appendEvent(events: TraceEvent[], event: TraceEvent): TraceEvent[] {
  if (events.length < EVENT_CAP) return [...events, event];
  return [...events.slice(-(EVENT_CAP - 1)), event];
}

function toMeta(r: SavedSessionRecord): SavedSessionMeta {
  return {
    id: r.id,
    name: r.name,
    savedAt: r.savedAt,
    programId: r.programId,
    sourceHash: r.sourceHash,
    programName: r.programName,
    breakpoints: r.breakpoints,
    mode: r.mode,
    speedMs: r.speedMs,
    budget: r.budget,
    steps: r.steps,
    debug: r.debug,
  };
}
