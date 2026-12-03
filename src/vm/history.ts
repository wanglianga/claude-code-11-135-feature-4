/**
 * 反向调试历史（父任务基本执行模式；不含流水线/中断）。
 *
 * 设计要点（对应题目要求）：
 *  1. 每次“成功提交”的指令形成沿分支路径连续的步骤号 seq（= MachineState.steps），
 *     记录指令源码身份（pc/line/op/text）与前后架构态差异；HALT 也是一条可回退步骤；
 *     取指失败/装载失败都不产生历史步骤。
 *  2. 两种保存策略可切换：
 *     - snapshot：每步在检查点池保存完整机器快照，回退/跳转直接取快照（replayed=0）；
 *     - delta：每步只存寄存器变化与“写集旧值”（STORE 同值写也记录 old/new），
 *       每 checkpointInterval 步存一个完整检查点；跳到远处时从最近检查点用引擎重放，
 *       统计重放指令数，并逐步校验重放摘要与写集旧值。
 *     回一步优先用本步记录的旧值做逆推（STORE 旧值是强制记录的，不能用当前内存反推）。
 *  3. 回退后修改寄存器/内存 → 新增显式 patch（补丁）步骤并 fork 出新分支；
 *     旧分支未来节点原样保留、只读可比较；新分支从补丁后的当前态继续执行，
 *     仍由 Studio 的预算/断点约束。分支是树：子分支路径经祖先链共享检查点；
 *     删除一支只回收不再被任何存活节点引用的检查点。
 *  4. 历史段绑定装载映像（programId + sourceHash）与装载初态；重装/换程序另开段，
 *     旧源码位置不套到新程序。
 *  5. 所有重建都校验状态摘要/写集；不符即标记 corruption 并抛 HistoryCorruptionError，
 *     调用方必须停止历史调试，不得用近似状态继续。
 *  6. 纯数据 toJSON/fromJSON，可随 IndexedDB 存档保存恢复：分支树、补丁、观察命中、
 *     回退位置与统计一致。
 */
import { stepDecode } from './engine';
import {
  LoadedProgram,
  MachineState,
  MemWrite,
  OpCode,
  RegIndex,
  StepResult,
  WORD_MASK,
} from './types';
import { fnv1aHex } from './util';

export type HistoryStorageMode = 'snapshot' | 'delta';

/** 历史损坏标记（一旦置位，本段所有导航/记录/补丁都被拒绝）。 */
export interface HistoryCorruption {
  reason: string;
  at?: string;
  branchId?: string;
  nodeId?: string;
  seq?: number;
}

export class HistoryCorruptionError extends Error {
  readonly corruption: HistoryCorruption;
  constructor(corruption: HistoryCorruption) {
    super(`反向历史校验失败：${corruption.reason}`);
    this.name = 'HistoryCorruptionError';
    this.corruption = corruption;
  }
}

/** 历史段与装载映像绑定失败（身份/版本不符）。 */
export class HistoryBindError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryBindError';
  }
}

export interface RegChangeRecord {
  index: RegIndex;
  from: number;
  to: number;
}

/** 补丁对寄存器/内存的一次显式修改（含旧值）。 */
export interface PatchEdit {
  kind: 'reg' | 'mem';
  index?: RegIndex;
  addr?: number;
  from: number;
  to: number;
}

export interface PatchEditInput {
  kind: 'reg' | 'mem';
  index?: number;
  addr?: number;
  value: number;
}

export type HistoryNodeKind = 'instruction' | 'patch' | 'anchor';

/**
 * 一个历史节点（一条已提交指令 / 一个调试补丁 / 一个旧存档恢复锚点）。
 * 节点自身不含完整机器态；完整态在检查点池 cps 中按 cpId 共享。
 */
export interface HistoryNode {
  id: string;
  branchId: string;
  kind: HistoryNodeKind;
  /** 沿分支路径的连续步骤号（指令提交序号 = machine.steps；补丁/锚点取所在锚点 steps） */
  seq: number;
  /** 分支内补丁序号（仅 patch） */
  patchNo?: number;
  /** 旧存档（无历史）恢复时的锚点说明 */
  anchorLabel?: string;
  // ---- 指令源码身份（instruction） ----
  pc?: number;
  line?: number;
  op?: OpCode;
  text?: string;
  // ---- 架构态差异 ----
  /** 值实际变化的寄存器（含 from/to，回退逆推用） */
  regs: RegChangeRecord[];
  /** 该节点之后的 R0..R3 完整值（4 个数；寄存器常量观察用） */
  afterRegs: number[];
  /**
   * 内存写集：指令节点 = 本步全部 STORE（含同值写，old===new）；
   * 补丁节点 = 补丁内存编辑；锚点为空。
   */
  memWrites: MemWrite[];
  pcFrom: number;
  pcTo: number;
  halted: boolean;
  stopReason?: 'halt';
  // ---- 存储 / 校验 ----
  /** 该节点是检查点时，指向共享检查点池中的完整后态 */
  cpId?: string;
  /** 后态摘要（stateDigest），重建/重放必须逐节点吻合 */
  digest: string;
  /** 补丁详情 */
  patch?: { label: string; edits: PatchEdit[] };
}

export interface HistoryBranch {
  id: string;
  name: string;
  /** 父分支；根分支为 'main'，parentBranchId=null */
  parentBranchId: string | null;
  /** fork 时在父分支上的查看节点（null = 从装载初态分叉） */
  forkNodeId: string | null;
  /** fork 点步骤号（0 = 初态） */
  forkSeq: number;
  nodes: HistoryNode[];
  headNodeId: string | null;
}

export type WatchSpec =
  | { id: string; type: 'regEq'; reg: RegIndex; value: number }
  | { id: string; type: 'memChange'; addr: number };

/** 新建观察点时由调用方提供的字段（id 由历史段分配）。 */
export type NewWatchSpec =
  | { type: 'regEq'; reg: RegIndex; value: number }
  | { type: 'memChange'; addr: number };

export interface WatchHit {
  watchId?: string;
  branchId: string;
  nodeId: string;
  seq: number;
  nodeKind: HistoryNodeKind;
  line?: number;
  pc?: number;
  op?: OpCode;
  text?: string;
  /** 人类可读命中说明 */
  detail: string;
  addr?: number;
  from?: number;
  to?: number;
  reg?: RegIndex;
  value?: number;
  /** 内存写是否真的改变了值（同值 STORE 为 false） */
  changed?: boolean;
}

export type WatchRecord = WatchSpec & { lastHit: WatchHit | null };

export interface ViewRef {
  branchId: string;
  /** null 表示装载初态（步骤 0） */
  nodeId: string | null;
  seq: number;
}

export interface NavStats {
  kind: 'seek' | 'back' | 'forward' | 'replay';
  targetSeq: number;
  targetNodeId?: string;
  /** 本次重建实际用引擎重放的指令数（快照/逆推/增量前向为 0） */
  replayed: number;
  /** 重放起点检查点步骤号 */
  checkpointSeq: number;
  /** snapshot=直接快照；replay=检查点+引擎重放；inverse=旧值逆推；delta=记录增量前向 */
  via: 'snapshot' | 'replay' | 'inverse' | 'delta' | 'initial';
  ok: true;
}

export interface NavResult {
  machine: MachineState;
  nav: NavStats;
}

export interface HistoryMetrics {
  instructionNodes: number;
  patchNodes: number;
  anchorNodes: number;
  branchCount: number;
  /** 检查点池中的完整快照数（含初态 cp:initial） */
  checkpointStates: number;
  /** 增量记账的历史载荷字节数（节点 JSON + 检查点 JSON，近似序列化大小） */
  storedBytes: number;
}

export interface BranchView {
  id: string;
  name: string;
  parentBranchId: string | null;
  forkSeq: number;
  forkNodeId: string | null;
  headSeq: number;
  nodeCount: number;
  instructionCount: number;
  isRoot: boolean;
  isCurrent: boolean;
}

export interface PositionView {
  branchId: string;
  branchName: string;
  nodeId: string | null;
  seq: number;
  nodeKind: HistoryNodeKind | null;
  label: string;
  line?: number;
  pc?: number;
  op?: OpCode;
  text?: string;
}

export interface HistoryView {
  programId: string;
  sourceHash: string;
  storageMode: HistoryStorageMode;
  checkpointInterval: number;
  corrupted: HistoryCorruption | null;
  position: PositionView;
  branches: BranchView[];
  watches: WatchRecord[];
  lastNav: NavStats | null;
  metrics: HistoryMetrics;
  canBack: boolean;
  canForward: boolean;
  /** 当前查看分支的头部步骤号 */
  headSeq: number;
}

/** toJSON 的持久化结构（纯 JSON 数据，可结构化克隆进 IndexedDB）。 */
export interface HistorySegmentData {
  version: 1;
  programId: string;
  sourceHash: string;
  initial: MachineState;
  storageMode: HistoryStorageMode;
  checkpointInterval: number;
  cps: Record<string, MachineState>;
  branches: Record<string, HistoryBranch>;
  watches: WatchRecord[];
  view: ViewRef;
  corruption: HistoryCorruption | null;
  counters: { nodeCounter: number; branchCounter: number; watchCounter: number };
}

const INITIAL_CP_ID = 'cp:initial';
const MAX_LINEAGE_GUARD = 2_000_000;

/** 机器态摘要：规范化拼接后 FNV-1a；任一字段被篡改都会改变摘要。 */
export function stateDigest(m: MachineState): string {
  const canonical = `${m.pc}|${m.steps}|${m.halted ? 1 : 0}|${m.regs.join(',')}|${m.mem.join(',')}`;
  return `st-${fnv1aHex(canonical)}`;
}

export function cloneMachine(m: MachineState): MachineState {
  return {
    regs: m.regs.slice(),
    mem: m.mem.slice(),
    pc: m.pc,
    steps: m.steps,
    halted: m.halted,
    fetchError: m.fetchError ? { ...m.fetchError } : null,
  };
}

function isValidMachine(raw: unknown): raw is MachineState {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Partial<MachineState>;
  return (
    Array.isArray(m.regs) &&
    m.regs.length === 4 &&
    m.regs.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= WORD_MASK) &&
    Array.isArray(m.mem) &&
    m.mem.length === 256 &&
    m.mem.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= WORD_MASK) &&
    typeof m.pc === 'number' && Number.isInteger(m.pc) && m.pc >= 0 &&
    typeof m.steps === 'number' && Number.isInteger(m.steps) && m.steps >= 0 &&
    typeof m.halted === 'boolean'
  );
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function sameWrites(a: MemWrite[], b: MemWrite[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((w, i) => w.addr === b[i].addr && w.from === b[i].from && w.to === b[i].to);
}

function sameRegChanges(a: RegChangeRecord[], b: RegChangeRecord[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((r, i) => r.index === b[i].index && r.from === b[i].from && r.to === b[i].to);
}

export class HistorySegment {
  readonly program: LoadedProgram;
  storageMode: HistoryStorageMode;
  checkpointInterval: number;
  /** 绑定的装载初态（全零 PC=0） */
  readonly initial: MachineState;

  /** 共享检查点池：cpId -> 完整后态（分支祖先链可共享；删除分支时引用计数 GC） */
  cps: Record<string, MachineState> = {};
  branches: Record<string, HistoryBranch> = {};
  watches: WatchRecord[] = [];
  view: ViewRef = { branchId: 'main', nodeId: null, seq: 0 };
  corruption: HistoryCorruption | null = null;
  lastNav: NavStats | null = null;

  private nodeById = new Map<string, HistoryNode>();
  private nodeCounter = 0;
  private branchCounter = 0;
  private watchCounter = 0;
  private byteAccount = 0;
  /** 节点计数增量维护，避免高频 emit 时 describe() 全量扫描（长循环 O(n²)）。 */
  private nodeCounts = { instruction: 0, patch: 0, anchor: 0 };
  /** 每个分支的指令节点数（describe 视图用，增量维护）。 */
  private branchInstructionCount = new Map<string, number>();

  constructor(
    program: LoadedProgram,
    opts: { mode?: HistoryStorageMode; interval?: number; initial?: MachineState } = {},
  ) {
    this.program = program;
    this.storageMode = opts.mode ?? 'delta';
    this.checkpointInterval = clampInterval(opts.interval ?? 64);
    this.initial = opts.initial ? cloneMachine(opts.initial) : createZeroInitial();
    this.cps[INITIAL_CP_ID] = cloneMachine(this.initial);
    this.current = cloneMachine(this.initial);
    this.branches.main = {
      id: 'main',
      name: '主分支（原始执行序列）',
      parentBranchId: null,
      forkNodeId: null,
      forkSeq: 0,
      nodes: [],
      headNodeId: null,
    };
    this.byteAccount = jsonBytes(this.initial);
  }

  // ---- 损坏处理 -----------------------------------------------------------

  private fail(c: HistoryCorruption): never {
    this.corruption = c;
    throw new HistoryCorruptionError(c);
  }

  private assertHealthy(): void {
    if (this.corruption) throw new HistoryCorruptionError(this.corruption);
  }

  /** 当前查看位置对应的机器态（每次导航/记录/补丁后同步）。 */
  get currentMachine(): MachineState {
    return this.current;
  }

  private current!: MachineState;

  // ---- 记录已提交指令 ------------------------------------------------------

  /**
   * 记录一条成功提交的指令。若当前查看位置不在所在分支头部（用户回退过），
   * 自动 fork 新分支承载这次执行——旧未来留在父分支只读保留。
   */
  recordStep(result: StepResult): HistoryNode | null {
    this.assertHealthy();
    if (result.kind !== 'instruction') {
      // 取指失败没有成功提交任何指令，按题意不入历史。
      return null;
    }
    const ev = result.event;
    const machine = result.machine;

    const branch = this.resolveAppendBranch();
    const node: HistoryNode = {
      id: `n${++this.nodeCounter}`,
      branchId: branch.id,
      kind: 'instruction',
      seq: machine.steps,
      pc: ev.pc,
      line: ev.line,
      op: ev.op ?? undefined,
      text: ev.text,
      regs: ev.changes.regs.map((r) => ({ index: r.index, from: r.from, to: r.to })),
      afterRegs: machine.regs.slice(),
      memWrites: ev.changes.writes.map((w) => ({ addr: w.addr, from: w.from, to: w.to, rs: w.rs })),
      pcFrom: ev.changes.pcFrom,
      pcTo: ev.changes.pcTo,
      halted: machine.halted,
      ...(machine.halted ? { stopReason: 'halt' as const } : {}),
      digest: stateDigest(machine),
    };

    this.attachCheckpointIfNeeded(node, machine);
    this.pushNode(branch, node);

    this.view = { branchId: branch.id, nodeId: node.id, seq: node.seq };
    this.current = machine;
    this.lastNav = null;
    return node;
  }

  /**
   * 应用显式调试补丁（改寄存器/内存）。回退位置不在分支头时先 fork 新分支，
   * 补丁本身成为新分支上一个明确的 patch 步骤，并始终带完整检查点。
   */
  applyPatch(inputs: PatchEditInput[]): { machine: MachineState; node: HistoryNode; branch: HistoryBranch } {
    this.assertHealthy();
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new Error('补丁为空：请至少修改一个寄存器或内存地址。');
    }

    const before = this.current;
    const machine = cloneMachine(before);
    const edits: PatchEdit[] = [];
    const regs: RegChangeRecord[] = [];
    const memWrites: MemWrite[] = [];

    for (const input of inputs) {
      const value = Number(input.value);
      if (!Number.isInteger(value) || value < 0 || value > WORD_MASK) {
        throw new Error(`补丁值非法：${String(input.value)} 不是 0..65535 的整数。`);
      }
      if (input.kind === 'reg') {
        const index = Number(input.index);
        if (!Number.isInteger(index) || index < 0 || index > 3) {
          throw new Error(`补丁寄存器非法：R${String(input.index)}（只支持 R0..R3）。`);
        }
        const regIndex = index as RegIndex;
        const from = machine.regs[regIndex];
        const to = value & WORD_MASK;
        if (from === to) continue; // 同值修改不产生补丁步骤
        machine.regs[regIndex] = to;
        edits.push({ kind: 'reg', index: regIndex, from, to });
        regs.push({ index: regIndex, from, to });
      } else {
        const addr = Number(input.addr);
        if (!Number.isInteger(addr) || addr < 0 || addr > 255) {
          throw new Error(`补丁地址非法：${String(input.addr)}（只支持 0..255）。`);
        }
        const from = machine.mem[addr];
        const to = value & WORD_MASK;
        if (from === to) continue;
        machine.mem[addr] = to;
        edits.push({ kind: 'mem', addr, from, to });
        memWrites.push({ addr, from, to });
      }
    }

    if (edits.length === 0) {
      throw new Error('补丁没有实际修改：所有新值都与当前值相同。');
    }

    const branch = this.resolveAppendBranch();
    const patchNo = branch.nodes.filter((n) => n.kind === 'patch').length + 1;
    const node: HistoryNode = {
      id: `n${++this.nodeCounter}`,
      branchId: branch.id,
      kind: 'patch',
      // 补丁不是指令，不推进步骤号；挂在当前查看步骤号上
      seq: this.view.seq,
      patchNo,
      regs,
      afterRegs: machine.regs.slice(),
      memWrites,
      pcFrom: before.pc,
      pcTo: machine.pc,
      halted: machine.halted,
      digest: stateDigest(machine),
      patch: { label: `调试补丁 #${patchNo}`, edits },
    };
    // 补丁态是新分支的重放锚点，始终保存完整快照
    const cpId = `cp-${node.id}`;
    this.cps[cpId] = cloneMachine(machine);
    node.cpId = cpId;
    this.byteAccount += jsonBytes(machine) + cpId.length;

    this.pushNode(branch, node);
    this.view = { branchId: branch.id, nodeId: node.id, seq: node.seq };
    this.current = machine;
    this.lastNav = null;
    return { machine, node, branch };
  }

  /**
   * 旧版存档（不含历史段）恢复时，用存档完整机器态播种一个锚点检查点，
   * 使后续单步/回退在“恢复点”之后自洽；锚点之前不伪造执行历史。
   */
  adoptRestoredMachine(machine: MachineState, label = '存档恢复点'): HistoryNode {
    this.assertHealthy();
    const branch = this.branches.main;
    const node: HistoryNode = {
      id: `n${++this.nodeCounter}`,
      branchId: 'main',
      kind: 'anchor',
      seq: machine.steps,
      anchorLabel: label,
      regs: [],
      afterRegs: machine.regs.slice(),
      memWrites: [],
      pcFrom: machine.pc,
      pcTo: machine.pc,
      halted: machine.halted,
      digest: stateDigest(machine),
    };
    const cpId = `cp-${node.id}`;
    this.cps[cpId] = cloneMachine(machine);
    node.cpId = cpId;
    this.byteAccount += jsonBytes(machine) + cpId.length;
    this.pushNode(branch, node);
    this.view = { branchId: 'main', nodeId: node.id, seq: node.seq };
    this.current = cloneMachine(machine);
    return node;
  }

  // ---- 分支树 --------------------------------------------------------------

  /**
   * 决定下一个节点挂到哪个分支：
   * 当前视图在该分支头部 → 原地追加；否则 fork 新分支（旧未来保留）。
   */
  private resolveAppendBranch(): HistoryBranch {
    const viewBranch = this.branches[this.view.branchId];
    if (!viewBranch) {
      this.fail({ reason: `当前视图分支 ${this.view.branchId} 不存在`, at: 'append' });
    }
    const atHead =
      this.view.nodeId === null
        ? viewBranch.headNodeId === null
        : this.view.nodeId === viewBranch.headNodeId;
    if (atHead) return viewBranch;

    // 从当前查看节点分叉
    const forkNodeId = this.view.nodeId;
    const forkSeq = this.view.seq;
    const id = `b${++this.branchCounter}`;
    const branch: HistoryBranch = {
      id,
      name: `分支 ${this.branchCounter}（自步骤 #${forkSeq} 分叉）`,
      parentBranchId: viewBranch.id,
      forkNodeId,
      forkSeq,
      nodes: [],
      headNodeId: null,
    };
    this.branches[id] = branch;
    // 新分支的初始视图先落在分叉点；首个节点追加后更新
    this.view = { branchId: id, nodeId: null, seq: forkSeq };
    return branch;
  }

  private pushNode(branch: HistoryBranch, node: HistoryNode): void {
    branch.nodes.push(node);
    branch.headNodeId = node.id;
    this.nodeById.set(node.id, node);
    if (node.kind === 'instruction') {
      this.nodeCounts.instruction += 1;
      this.branchInstructionCount.set(branch.id, (this.branchInstructionCount.get(branch.id) ?? 0) + 1);
    } else if (node.kind === 'patch') this.nodeCounts.patch += 1;
    else this.nodeCounts.anchor += 1;
    this.byteAccount += jsonBytes(node);
  }

  private attachCheckpointIfNeeded(node: HistoryNode, machine: MachineState): void {
    if (this.storageMode === 'snapshot' || node.seq % this.checkpointInterval === 0) {
      const cpId = `cp-${node.id}`;
      this.cps[cpId] = cloneMachine(machine);
      node.cpId = cpId;
      this.byteAccount += jsonBytes(machine) + cpId.length;
    }
  }

  /** 切换查看某分支头部（只读导航；之后若执行/补丁会再按分叉规则处理）。 */
  viewBranchHead(branchId: string): NavResult {
    this.assertHealthy();
    const branch = this.branches[branchId];
    if (!branch) throw new Error(`分支不存在：${branchId}`);
    if (!branch.headNodeId) {
      const machine = cloneMachine(this.initial);
      this.view = { branchId, nodeId: null, seq: 0 };
      this.current = machine;
      this.lastNav = { kind: 'seek', targetSeq: 0, replayed: 0, checkpointSeq: 0, via: 'initial', ok: true };
      return { machine, nav: this.lastNav };
    }
    return this.seekNode(branch.headNodeId);
  }

  /**
   * 删除一支（含其后代子树）。删除后回收不再被任何存活节点引用的检查点；
   * 祖先/兄弟分支仍共享的检查点（如分叉点所在主分支检查点）原样保留。
   * 若当前视图位于被删子树，视图移到被删根分支的父分支分叉点。
   */
  deleteBranch(branchId: string): { deleted: string[]; removedCheckpoints: number; machine: MachineState | null } {
    this.assertHealthy();
    if (branchId === 'main') throw new Error('根分支 main 不能删除（可使用“重置/重新装载”另开历史段）。');
    const root = this.branches[branchId];
    if (!root) throw new Error(`分支不存在：${branchId}`);
    const parentId = root.parentBranchId as string;
    const parentForkNodeId = root.forkNodeId;

    const toDelete = new Set<string>();
    const collect = (id: string): void => {
      toDelete.add(id);
      for (const b of Object.values(this.branches)) {
        if (b.parentBranchId === id) collect(b.id);
      }
    };
    collect(branchId);

    const removedCpIds = new Set<string>();
    for (const id of toDelete) {
      const b = this.branches[id];
      for (const n of b.nodes) {
        this.nodeById.delete(n.id);
        if (n.cpId) removedCpIds.add(n.cpId);
        if (n.kind === 'instruction') this.nodeCounts.instruction -= 1;
        else if (n.kind === 'patch') this.nodeCounts.patch -= 1;
        else this.nodeCounts.anchor -= 1;
      }
      this.branchInstructionCount.delete(id);
      delete this.branches[id];
    }

    const referenced = new Set<string>([INITIAL_CP_ID]);
    for (const b of Object.values(this.branches)) {
      for (const n of b.nodes) if (n.cpId) referenced.add(n.cpId);
    }
    let removedCheckpoints = 0;
    for (const cpId of removedCpIds) {
      if (!referenced.has(cpId) && this.cps[cpId]) {
        delete this.cps[cpId];
        removedCheckpoints += 1;
      }
    }

    // 观察命中若指向被删节点则清空（观察定义本身保留）
    for (const w of this.watches) {
      if (w.lastHit && !this.nodeById.has(w.lastHit.nodeId)) w.lastHit = null;
    }

    let machine: MachineState | null = null;
    if (toDelete.has(this.view.branchId) || (this.view.nodeId && !this.nodeById.has(this.view.nodeId))) {
      if (parentForkNodeId && this.nodeById.has(parentForkNodeId)) {
        const r = this.seekNode(parentForkNodeId);
        machine = r.machine;
      } else {
        const r = this.seekSeq(0, parentId);
        machine = r.machine;
      }
    }
    return { deleted: [...toDelete], removedCheckpoints, machine };
  }

  // ---- 路径装配 ------------------------------------------------------------

  /**
   * 装配某个视图引用对应的根→当前节点路径：
   * 子分支只包含自己的节点，祖先分支只截取到本分支的 forkNode（不含祖先的旧未来）。
   */
  lineageNodes(ref: Pick<ViewRef, 'branchId' | 'nodeId'>): HistoryNode[] {
    const chain: Array<{ branch: HistoryBranch; cutNodeId: string | null }> = [];
    let branchId = ref.branchId;
    let cutNodeId: string | null = ref.nodeId;
    let guard = 0;
    for (;;) {
      const branch = this.branches[branchId];
      if (!branch) this.fail({ reason: `路径上的分支 ${branchId} 不存在`, at: 'lineage' });
      chain.push({ branch, cutNodeId });
      if (branch.parentBranchId === null) break;
      cutNodeId = branch.forkNodeId;
      branchId = branch.parentBranchId as string;
      if (++guard > MAX_LINEAGE_GUARD) this.fail({ reason: '分支链过深，疑似循环', at: 'lineage' });
    }
    chain.reverse();

    const out: HistoryNode[] = [];
    for (const { branch, cutNodeId } of chain) {
      if (cutNodeId === null) {
        out.push(...branch.nodes);
        continue;
      }
      const idx = branch.nodes.findIndex((n) => n.id === cutNodeId);
      if (idx < 0) {
        this.fail({
          reason: `分叉/查看节点 ${cutNodeId} 不在分支 ${branch.id} 中（分支树可能已损坏）`,
          branchId: branch.id,
          at: 'lineage',
        });
      }
      out.push(...branch.nodes.slice(0, idx + 1));
    }
    return out;
  }

  // ---- 导航：回一步 / 前进一步 / 跳到指定步 -------------------------------

  /** 回退一步：用当前节点记录的旧值逆推（STORE 旧值在此被强制使用），并校验前态摘要。 */
  back(): NavResult | null {
    this.assertHealthy();
    if (this.view.nodeId === null) return null;
    const lineage = this.lineageNodes(this.view);
    const idx = lineage.length - 1;
    const node = lineage[idx];
    const prevNode = idx > 0 ? lineage[idx - 1] : null;

    const previous = this.invertNode(this.current, node);
    const expectedDigest = prevNode ? prevNode.digest : stateDigest(this.initial);
    if (stateDigest(previous) !== expectedDigest) {
      this.fail({
        reason: `回退逆推摘要不符：步骤 #${node.seq}（${node.text ?? node.patch?.label ?? node.kind}）记录的旧值无法还原前一状态`,
        branchId: node.branchId,
        nodeId: node.id,
        seq: node.seq,
        at: 'back',
      });
    }

    if (prevNode) {
      this.view = { branchId: prevNode.branchId, nodeId: prevNode.id, seq: prevNode.seq };
    } else {
      this.view = { branchId: 'main', nodeId: null, seq: 0 };
    }
    this.current = previous;
    this.lastNav = {
      kind: 'back',
      targetSeq: this.view.seq,
      targetNodeId: this.view.nodeId ?? undefined,
      replayed: 0,
      checkpointSeq: node.seq,
      via: 'inverse',
      ok: true,
    };
    return { machine: previous, nav: this.lastNav };
  }

  /** 向前一步：按记录的增量/检查点把当前态推进到同分支下一个已记录节点，并校验摘要。 */
  forward(): NavResult | null {
    this.assertHealthy();
    const branch = this.branches[this.view.branchId];
    if (!branch) this.fail({ reason: `视图分支 ${this.view.branchId} 不存在`, at: 'forward' });

    let next: HistoryNode | undefined;
    if (this.view.nodeId === null) {
      next = branch.nodes[0];
    } else {
      const i = branch.nodes.findIndex((n) => n.id === this.view.nodeId);
      if (i < 0) {
        this.fail({ reason: '视图节点不属于当前分支，无法向前重放', at: 'forward' });
      }
      next = branch.nodes[i + 1];
    }
    if (!next) return null;

    const machine = this.applyNodeForward(this.current, next);
    if (stateDigest(machine) !== next.digest) {
      this.fail({
        reason: `向前重放摘要不符：步骤 #${next.seq}（${next.text ?? next.patch?.label ?? next.kind}）`,
        branchId: next.branchId,
        nodeId: next.id,
        seq: next.seq,
        at: 'forward',
      });
    }

    this.view = { branchId: next.branchId, nodeId: next.id, seq: next.seq };
    this.current = machine;
    this.lastNav = {
      kind: 'forward',
      targetSeq: next.seq,
      targetNodeId: next.id,
      replayed: 0,
      checkpointSeq: next.seq,
      via: next.cpId ? 'snapshot' : 'delta',
      ok: true,
    };
    return { machine, nav: this.lastNav };
  }

  /** 沿当前分支把剩余已记录步骤全部向前重放到头部；返回推进的节点数。 */
  replayToHead(): { advanced: number; machine: MachineState } {
    this.assertHealthy();
    let advanced = 0;
    let guard = 0;
    for (;;) {
      const r = this.forward();
      if (!r) break;
      advanced += 1;
      if (++guard > MAX_LINEAGE_GUARD) this.fail({ reason: '向前重放步数超过上限', at: 'replay' });
    }
    this.lastNav = {
      kind: 'replay',
      targetSeq: this.view.seq,
      targetNodeId: this.view.nodeId ?? undefined,
      replayed: advanced,
      checkpointSeq: 0,
      via: 'delta',
      ok: true,
    };
    return { advanced, machine: this.current };
  }

  /** 跳到当前分支路径上的指定连续步骤号（0 = 初态）。 */
  seekSeq(seq: number, branchId?: string): NavResult {
    this.assertHealthy();
    if (!Number.isInteger(seq) || seq < 0) throw new Error(`步骤号非法：${String(seq)}`);
    const bid = branchId ?? this.view.branchId;
    const branch = this.branches[bid];
    if (!branch) throw new Error(`分支不存在：${bid}`);

    if (seq === 0) {
      const stats = this.reconstruct({ branchId: bid, nodeId: null, seq: 0 });
      this.view = { branchId: bid, nodeId: null, seq: 0 };
      this.current = stats.machine;
      this.lastNav = stats;
      return { machine: stats.machine, nav: stats };
    }

    const lineage = this.lineageNodes({ branchId: bid, nodeId: branch.headNodeId });
    // 步骤号只对应指令提交；补丁与分叉点共享步骤号，不作为跳号目标
    const node =
      [...lineage].reverse().find((n) => n.kind === 'instruction' && n.seq === seq) ??
      lineage.find((n) => n.seq === seq);
    if (!node) {
      const headSeq = lineage.length ? lineage[lineage.length - 1].seq : 0;
      throw new Error(`当前分支路径只记录到步骤 #${headSeq}，找不到步骤 #${seq}。`);
    }
    return this.seekNode(node.id);
  }

  /** 精确跳到某个历史节点（观察命中/分支树使用），带完整校验与重放计数。 */
  seekNode(nodeId: string): NavResult {
    this.assertHealthy();
    const node = this.nodeById.get(nodeId);
    if (!node) throw new Error(`未找到历史步骤节点：${nodeId}`);
    const ref: ViewRef = { branchId: node.branchId, nodeId: node.id, seq: node.seq };
    const stats = this.reconstruct(ref);
    this.view = ref;
    this.current = stats.machine;
    this.lastNav = stats;
    return { machine: stats.machine, nav: stats };
  }

  /**
   * 重建目标视图的机器态：
   *  - 目标自带检查点（snapshot 模式每步、delta 间隔点、补丁/锚点）→ 直接快照并校验摘要；
   *  - 否则从路径上最近检查点（或 cp:initial）用引擎逐条重放，逐步比对摘要与写集旧值，
   *    返回真实重放指令数。
   */
  private reconstruct(ref: ViewRef): NavStats & { machine: MachineState } {
    if (ref.nodeId === null) {
      return { machine: cloneMachine(this.initial), kind: 'seek', targetSeq: 0, replayed: 0, checkpointSeq: 0, via: 'initial', ok: true };
    }
    const lineage = this.lineageNodes(ref);
    const target = lineage[lineage.length - 1];
    if (target.id !== ref.nodeId) {
      this.fail({ reason: '重建目标不在路径末端', nodeId: ref.nodeId, at: 'reconstruct' });
    }

    if (target.cpId) {
      const cp = this.cps[target.cpId];
      if (!cp) this.fail({ reason: `检查点 ${target.cpId} 缺失`, nodeId: target.id, at: 'seek' });
      const machine = cloneMachine(cp);
      if (stateDigest(machine) !== target.digest) {
        this.fail({
          reason: `快照摘要与步骤记录不符：步骤 #${target.seq} 的检查点被改动或损坏`,
          branchId: target.branchId,
          nodeId: target.id,
          seq: target.seq,
          at: 'seek',
        });
      }
      return {
        machine,
        kind: 'seek',
        targetSeq: target.seq,
        targetNodeId: target.id,
        replayed: 0,
        checkpointSeq: target.seq,
        via: 'snapshot',
        ok: true,
      };
    }

    let cpNode: HistoryNode | null = null;
    for (let i = lineage.length - 2; i >= 0; i--) {
      if (lineage[i].cpId) {
        cpNode = lineage[i];
        break;
      }
    }
    const cpId = cpNode?.cpId ?? INITIAL_CP_ID;
    const cpState = this.cps[cpId];
    if (!cpState) this.fail({ reason: `重放起点检查点 ${cpId} 缺失`, at: 'replay' });

    const startIndex = cpNode ? lineage.indexOf(cpNode) + 1 : 0;
    let machine = cloneMachine(cpState);
    let replayed = 0;

    for (let i = startIndex; i < lineage.length; i++) {
      const rec = lineage[i];
      if (rec.kind !== 'instruction') {
        this.fail({
          reason: `重放路径中出现无检查点的 ${rec.kind} 节点，无法用指令引擎重放`,
          nodeId: rec.id,
          seq: rec.seq,
          at: 'replay',
        });
      }
      const result = stepDecode(this.program, machine);
      if (result.kind === 'fetch') {
        this.fail({
          reason: `从检查点 #${cpNode?.seq ?? 0} 重放到步骤 #${rec.seq} 时取指越界，与历史记录矛盾`,
          nodeId: rec.id,
          seq: rec.seq,
          at: 'replay',
        });
      }
      if (stateDigest(result.machine) !== rec.digest) {
        this.fail({
          reason: `重放摘要不符：步骤 #${rec.seq}（${rec.text}）重建出的 PC/寄存器/内存与记录不一致`,
          branchId: rec.branchId,
          nodeId: rec.id,
          seq: rec.seq,
          at: 'replay',
        });
      }
      const ch = result.event.changes;
      if (
        !sameWrites(ch.writes, rec.memWrites) ||
        !sameRegChanges(ch.regs, rec.regs) ||
        ch.pcFrom !== rec.pcFrom ||
        ch.pcTo !== rec.pcTo
      ) {
        this.fail({
          reason: `旧值/写集校验不符：步骤 #${rec.seq}（${rec.text}）的 STORE 前值或寄存器差异与引擎重放不一致`,
          branchId: rec.branchId,
          nodeId: rec.id,
          seq: rec.seq,
          at: 'replay',
        });
      }
      machine = result.machine;
      replayed += 1;
    }

    return {
      machine,
      kind: 'seek',
      targetSeq: target.seq,
      targetNodeId: target.id,
      replayed,
      checkpointSeq: cpNode?.seq ?? 0,
      via: 'replay',
      ok: true,
    };
  }

  /** 用节点记录的旧值把“节点后态”逆推为“节点前态”（不经过引擎、不查当前内存）。 */
  private invertNode(after: MachineState, node: HistoryNode): MachineState {
    const m = cloneMachine(after);
    for (const r of node.regs) m.regs[r.index] = r.from;
    for (const w of node.memWrites) m.mem[w.addr] = w.from;
    m.pc = node.pcFrom;
    // 指令节点执行前不可能处于 halted（HALT 是唯一置位指令且序列在此停止）；
    // 补丁/锚点不改变停止标志，保持节点记录的后态值。
    m.halted = node.kind === 'instruction' ? false : node.halted;
    m.fetchError = null;
    m.steps = Math.max(0, node.seq - (node.kind === 'instruction' ? 1 : 0));
    return m;
  }

  /** 按节点记录把当前态前向应用为节点后态（增量精确应用，摘要由调用方校验）。 */
  private applyNodeForward(before: MachineState, node: HistoryNode): MachineState {
    if (node.kind === 'anchor' && node.cpId && this.cps[node.cpId]) {
      return cloneMachine(this.cps[node.cpId]);
    }
    const m = cloneMachine(before);
    m.regs = node.afterRegs.slice();
    for (const w of node.memWrites) m.mem[w.addr] = w.to;
    m.pc = node.pcTo;
    m.steps = node.seq;
    m.halted = node.halted;
    m.fetchError = null;
    return m;
  }

  /**
   * 全路径强校验：从装载初态沿指定分支（默认当前分支）完整重放/应用到头部，
   * 逐节点比对摘要与写集。供测试与面板“校验历史”使用。
   */
  verifyFullLineage(branchId: string = this.view.branchId): { checked: number; finalSteps: number } {
    this.assertHealthy();
    const branch = this.branches[branchId];
    if (!branch) throw new Error(`分支不存在：${branchId}`);
    const lineage = this.lineageNodes({ branchId, nodeId: branch.headNodeId });
    let machine = cloneMachine(this.initial);
    let checked = 0;
    for (const node of lineage) {
      if (node.kind === 'instruction') {
        const result = stepDecode(this.program, machine);
        if (result.kind === 'fetch') {
          this.fail({ reason: `全路径校验在步骤 #${node.seq} 取指越界`, nodeId: node.id, at: 'verify' });
        }
        if (stateDigest(result.machine) !== node.digest) {
          this.fail({ reason: `全路径校验摘要不符：步骤 #${node.seq}`, nodeId: node.id, seq: node.seq, at: 'verify' });
        }
        if (!sameWrites(result.event.changes.writes, node.memWrites)) {
          this.fail({ reason: `全路径校验写集旧值不符：步骤 #${node.seq}`, nodeId: node.id, seq: node.seq, at: 'verify' });
        }
        machine = result.machine;
      } else {
        machine = this.applyNodeForward(machine, node);
        if (stateDigest(machine) !== node.digest) {
          this.fail({ reason: `全路径校验摘要不符：${node.kind} 节点 ${node.id}`, nodeId: node.id, at: 'verify' });
        }
      }
      checked += 1;
    }
    return { checked, finalSteps: machine.steps };
  }

  // ---- 观察查询 ------------------------------------------------------------

  private hitFromWrite(node: HistoryNode, w: MemWrite, watchId?: string): WatchHit {
    const changed = w.from !== w.to;
    const rsName = w.rs !== undefined ? `R${w.rs}` : '寄存器';
    return {
      watchId,
      branchId: node.branchId,
      nodeId: node.id,
      seq: node.seq,
      nodeKind: node.kind,
      line: node.line,
      pc: node.pc,
      op: node.op,
      text: node.text,
      addr: w.addr,
      from: w.from,
      to: w.to,
      changed,
      detail:
        node.kind === 'patch'
          ? `补丁修改内存[${w.addr}]：${w.from} → ${w.to}${changed ? '' : '（同值）'}`
          : `STORE 地址 ${w.addr} ← ${rsName}：旧值 ${w.from} → 新值 ${w.to}` +
            (changed ? '（值改变）' : '（写相同值：算一次写入，但值未改变）') +
            `；步骤 #${node.seq} · 第 ${node.line ?? '?'} 行 ${node.text ?? ''}`,
    };
  }

  /** 按地址找最近一次“实际写入”（任何 STORE，含同值写）；默认从当前回退位置向回看。 */
  findLastWrite(addr: number, ref: ViewRef = this.view): WatchHit | null {
    if (!Number.isInteger(addr) || addr < 0 || addr > 255) throw new Error(`地址非法：${String(addr)}`);
    const lineage = this.lineageNodes(ref);
    for (let i = lineage.length - 1; i >= 0; i--) {
      const node = lineage[i];
      if (node.kind !== 'instruction') continue; // 程序写入只统计指令 STORE
      for (let j = node.memWrites.length - 1; j >= 0; j--) {
        const w = node.memWrites[j];
        if (w.addr === addr) return this.hitFromWrite(node, w);
      }
    }
    return null;
  }

  /** 列出某地址沿当前回看路径的全部程序 STORE 写入（时间正序；含同值写），供定位第一次坏写入。 */
  listWrites(addr: number, ref: ViewRef = this.view): WatchHit[] {
    if (!Number.isInteger(addr) || addr < 0 || addr > 255) throw new Error(`地址非法：${String(addr)}`);
    const out: WatchHit[] = [];
    for (const node of this.lineageNodes(ref)) {
      if (node.kind !== 'instruction') continue;
      for (const w of node.memWrites) {
        if (w.addr === addr) out.push(this.hitFromWrite(node, w));
      }
    }
    return out;
  }

  /** 按地址找最近一次“值改变”（old !== new；同值 STORE 被跳过，补丁修改也计入）。 */
  findLastMemChange(addr: number, ref: ViewRef = this.view): WatchHit | null {
    if (!Number.isInteger(addr) || addr < 0 || addr > 255) throw new Error(`地址非法：${String(addr)}`);
    const lineage = this.lineageNodes(ref);
    for (let i = lineage.length - 1; i >= 0; i--) {
      const node = lineage[i];
      for (let j = node.memWrites.length - 1; j >= 0; j--) {
        const w = node.memWrites[j];
        if (w.addr === addr && w.from !== w.to) return this.hitFromWrite(node, w);
      }
    }
    return null;
  }

  /**
   * 条件观察：寄存器等于常量的最近命中步。
   * 与“地址值改变”对称，命中“实际把该寄存器写成该常量”的那一步（真实转移，
   * 而非值保持期间的任意后续步）；补丁写入同样计入。
   */
  findLastRegConst(reg: RegIndex, value: number, ref: ViewRef = this.view): WatchHit | null {
    if (![0, 1, 2, 3].includes(reg)) throw new Error(`寄存器非法：R${reg}`);
    if (!Number.isInteger(value) || value < 0 || value > WORD_MASK) throw new Error(`常量非法：${String(value)}`);
    const lineage = this.lineageNodes(ref);
    for (let i = lineage.length - 1; i >= 0; i--) {
      const node = lineage[i];
      const wrote = node.regs.find((r) => r.index === reg && r.to === value);
      if (!wrote) continue;
      return {
        branchId: node.branchId,
        nodeId: node.id,
        seq: node.seq,
        nodeKind: node.kind,
        line: node.line,
        pc: node.pc,
        op: node.op,
        text: node.text,
        reg,
        value,
        from: wrote.from,
        to: wrote.to,
        changed: true,
        detail:
          `${node.kind === 'patch' ? '补丁' : `步骤 #${node.seq} · 第 ${node.line ?? '?'} 行 ${node.text ?? ''}`} 把 R${reg} ` +
          `从 ${wrote.from}（0x${wrote.from.toString(16).toUpperCase().padStart(4, '0')}）写成 ${value}（0x${value.toString(16).toUpperCase().padStart(4, '0')}），条件 R${reg}=${value} 命中`,
      };
    }
    return null;
  }

  // ---- 观察点定义（随存档持久化；命中可重算） --------------------------------

  addWatch(spec: NewWatchSpec & { id?: string }): WatchRecord {
    const id = spec.id ?? `w${++this.watchCounter}`;
    if (this.watches.some((w) => w.id === id)) throw new Error(`观察点 id 重复：${id}`);
    const record: WatchRecord =
      spec.type === 'regEq'
        ? { id, type: 'regEq', reg: spec.reg, value: spec.value, lastHit: null }
        : { id, type: 'memChange', addr: spec.addr, lastHit: null };
    this.watches.push(record);
    this.checkWatch(id);
    return record;
  }

  removeWatch(id: string): void {
    this.watches = this.watches.filter((w) => w.id !== id);
  }

  checkWatch(id: string): WatchHit | null {
    const w = this.watches.find((x) => x.id === id);
    if (!w) throw new Error(`观察点不存在：${id}`);
    let hit: WatchHit | null = null;
    if (w.type === 'regEq') hit = this.findLastRegConst(w.reg, w.value);
    else hit = this.findLastMemChange(w.addr);
    if (hit) hit.watchId = id;
    w.lastHit = hit;
    return hit;
  }

  // ---- 存储模式 / 统计 / 视图模型 -------------------------------------------

  setStorageMode(mode: HistoryStorageMode, interval?: number): void {
    this.storageMode = mode;
    if (interval !== undefined) this.checkpointInterval = clampInterval(interval);
  }

  private metrics(): HistoryMetrics {
    return {
      instructionNodes: this.nodeCounts.instruction,
      patchNodes: this.nodeCounts.patch,
      anchorNodes: this.nodeCounts.anchor,
      branchCount: Object.keys(this.branches).length,
      checkpointStates: Object.keys(this.cps).length,
      storedBytes: this.byteAccount,
    };
  }

  /** fromJSON 直接装载节点（不经 pushNode）后重算一次计数。 */
  private recountNodes(): void {
    this.nodeCounts = { instruction: 0, patch: 0, anchor: 0 };
    this.branchInstructionCount.clear();
    for (const b of Object.values(this.branches)) {
      let instructions = 0;
      for (const n of b.nodes) {
        if (n.kind === 'instruction') {
          this.nodeCounts.instruction += 1;
          instructions += 1;
        } else if (n.kind === 'patch') this.nodeCounts.patch += 1;
        else this.nodeCounts.anchor += 1;
      }
      this.branchInstructionCount.set(b.id, instructions);
    }
  }

  /** 精确序列化字节数（测试/面板“保存量”口径）。 */
  serializedBytes(): number {
    return jsonBytes(this.toJSON());
  }

  describe(): HistoryView {
    const branch = this.branches[this.view.branchId] ?? this.branches.main;
    let position: PositionView;
    if (this.view.nodeId === null) {
      position = {
        branchId: branch.id,
        branchName: branch.name,
        nodeId: null,
        seq: 0,
        nodeKind: null,
        label: '装载初态（步骤 #0 · PC=0 · 寄存器/内存全零）',
      };
    } else {
      const node = this.nodeById.get(this.view.nodeId);
      if (node) {
        const kindLabel =
          node.kind === 'patch'
            ? node.patch?.label ?? '调试补丁'
            : node.kind === 'anchor'
              ? node.anchorLabel ?? '恢复锚点'
              : `步骤 #${node.seq} · 第 ${node.line ?? '?'} 行 PC=${node.pc ?? '?'} ${node.text ?? node.op ?? ''}`;
        position = {
          branchId: node.branchId,
          branchName: this.branches[node.branchId]?.name ?? node.branchId,
          nodeId: node.id,
          seq: node.seq,
          nodeKind: node.kind,
          label: kindLabel,
          line: node.line,
          pc: node.pc,
          op: node.op,
          text: node.text,
        };
      } else {
        position = {
          branchId: branch.id,
          branchName: branch.name,
          nodeId: this.view.nodeId,
          seq: this.view.seq,
          nodeKind: null,
          label: `步骤 #${this.view.seq}`,
        };
      }
    }

    const currentBranch = this.branches[this.view.branchId];
    // O(1) 判断：视图在初态且分支有节点，或视图节点不是该分支头部，就还有向前记录
    const canForward =
      !!currentBranch &&
      (this.view.nodeId === null
        ? currentBranch.nodes.length > 0
        : this.view.nodeId !== currentBranch.headNodeId);

    const branches: BranchView[] = Object.values(this.branches).map((b) => {
      const last = b.nodes[b.nodes.length - 1];
      return {
        id: b.id,
        name: b.name,
        parentBranchId: b.parentBranchId,
        forkSeq: b.forkSeq,
        forkNodeId: b.forkNodeId,
        headSeq: last?.seq ?? 0,
        nodeCount: b.nodes.length,
        instructionCount: this.branchInstructionCount.get(b.id) ?? 0,
        isRoot: b.parentBranchId === null,
        isCurrent: b.id === this.view.branchId,
      };
    });

    return {
      programId: this.program.id,
      sourceHash: this.program.sourceHash,
      storageMode: this.storageMode,
      checkpointInterval: this.checkpointInterval,
      corrupted: this.corruption,
      position,
      branches,
      watches: this.watches.map((w) => ({ ...w, lastHit: w.lastHit ? { ...w.lastHit } : null })),
      lastNav: this.lastNav ? { ...this.lastNav } : null,
      metrics: this.metrics(),
      canBack: this.view.nodeId !== null,
      canForward,
      headSeq: currentBranch?.headNodeId ? (this.nodeById.get(currentBranch.headNodeId)?.seq ?? this.view.seq) : 0,
    };
  }

  // ---- 序列化 / 反序列化 ----------------------------------------------------

  toJSON(): HistorySegmentData {
    return {
      version: 1,
      programId: this.program.id,
      sourceHash: this.program.sourceHash,
      initial: cloneMachine(this.initial),
      storageMode: this.storageMode,
      checkpointInterval: this.checkpointInterval,
      cps: Object.fromEntries(Object.entries(this.cps).map(([id, m]) => [id, cloneMachine(m)])),
      branches: JSON.parse(JSON.stringify(this.branches)) as Record<string, HistoryBranch>,
      watches: JSON.parse(JSON.stringify(this.watches)) as WatchRecord[],
      view: { ...this.view },
      corruption: this.corruption ? { ...this.corruption } : null,
      counters: {
        nodeCounter: this.nodeCounter,
        branchCounter: this.branchCounter,
        watchCounter: this.watchCounter,
      },
    };
  }

  /**
   * 从存档数据重建历史段并做结构/摘要校验。
   * 身份/版本不符抛 HistoryBindError；结构损坏则返回带 corruption 标记的段
   * （调用方据此停止历史调试并保留已恢复机器态）。
   */
  static fromJSON(data: unknown, program: LoadedProgram): HistorySegment {
    if (!data || typeof data !== 'object') throw new HistoryBindError('反向历史数据为空。');
    const d = data as Partial<HistorySegmentData>;
    if (d.version !== 1) throw new HistoryBindError(`反向历史版本不支持：${String(d.version)}`);
    if (d.programId !== program.id || d.sourceHash !== program.sourceHash) {
      throw new HistoryBindError(
        `历史段绑定的程序身份（${String(d.programId)} / ${String(d.sourceHash)}）与当前装载（${program.id} / ${program.sourceHash}）不一致，拒绝套用旧源码位置。`,
      );
    }
    if (!isValidMachine(d.initial)) throw new HistoryBindError('历史段绑定的初态机器态不合法。');
    if (!d.cps || typeof d.cps !== 'object' || !d.branches || typeof d.branches !== 'object') {
      throw new HistoryBindError('历史段缺少检查点池或分支树。');
    }

    const seg = new HistorySegment(program, {
      mode: d.storageMode === 'snapshot' ? 'snapshot' : 'delta',
      interval: typeof d.checkpointInterval === 'number' ? d.checkpointInterval : 64,
      initial: d.initial,
    });

    seg.cps = {};
    for (const [id, m] of Object.entries(d.cps as Record<string, unknown>)) {
      if (!isValidMachine(m)) throw new HistoryBindError(`检查点 ${id} 的机器态不合法。`);
      seg.cps[id] = cloneMachine(m);
    }
    seg.branches = {};
    for (const [id, b] of Object.entries(d.branches as Record<string, HistoryBranch>)) {
      if (!b || typeof b !== 'object' || !Array.isArray(b.nodes)) {
        throw new HistoryBindError(`分支 ${id} 结构不合法。`);
      }
      seg.branches[id] = {
        id: b.id ?? id,
        name: b.name ?? id,
        parentBranchId: b.parentBranchId ?? null,
        forkNodeId: b.forkNodeId ?? null,
        forkSeq: typeof b.forkSeq === 'number' ? b.forkSeq : 0,
        headNodeId: b.headNodeId ?? null,
        nodes: b.nodes.map((n) => ({ ...n, regs: n.regs ?? [], afterRegs: n.afterRegs ?? [0, 0, 0, 0], memWrites: n.memWrites ?? [] })),
      };
      for (const n of seg.branches[id].nodes) seg.nodeById.set(n.id, n);
    }
    seg.watches = Array.isArray(d.watches) ? (JSON.parse(JSON.stringify(d.watches)) as WatchRecord[]) : [];
    seg.view = d.view && typeof d.view === 'object' ? { ...(d.view as ViewRef) } : { branchId: 'main', nodeId: null, seq: 0 };
    seg.corruption = d.corruption ? { ...d.corruption } : null;
    seg.nodeCounter = d.counters?.nodeCounter ?? 0;
    seg.branchCounter = d.counters?.branchCounter ?? 0;
    seg.watchCounter = d.counters?.watchCounter ?? 0;
    seg.byteAccount = jsonBytes(data);
    seg.recountNodes();

    const problems = seg.validateStructure();
    if (problems.length > 0 && !seg.corruption) {
      seg.corruption = { reason: problems[0], at: 'restore' };
    }
    return seg;
  }

  /** 结构与检查点摘要校验，返回问题列表（空 = 通过）。 */
  validateStructure(): string[] {
    const problems: string[] = [];
    if (!this.branches.main) problems.push('缺少根分支 main');
    for (const [bid, b] of Object.entries(this.branches)) {
      if (b.id !== bid) problems.push(`分支键 ${bid} 与 id ${b.id} 不一致`);
      if (b.parentBranchId && !this.branches[b.parentBranchId]) {
        problems.push(`分支 ${bid} 的父分支 ${b.parentBranchId} 不存在`);
      }
      if (b.forkNodeId) {
        const parent = b.parentBranchId ? this.branches[b.parentBranchId] : null;
        if (!parent || !parent.nodes.some((n) => n.id === b.forkNodeId)) {
          problems.push(`分支 ${bid} 的分叉节点 ${b.forkNodeId} 在父分支中不存在`);
        }
      }
      let prevSeq = -1;
      for (const n of b.nodes) {
        if (n.branchId !== b.id) problems.push(`节点 ${n.id} 的 branchId 不匹配`);
        if (!Number.isInteger(n.seq) || n.seq < 0) problems.push(`节点 ${n.id} 步骤号非法`);
        if (n.seq < prevSeq) problems.push(`分支 ${bid} 节点 ${n.id} 步骤号倒退`);
        prevSeq = Math.max(prevSeq, n.seq);
        if (n.cpId) {
          const cp = this.cps[n.cpId];
          if (!cp) problems.push(`节点 ${n.id} 引用的检查点 ${n.cpId} 缺失`);
          else if (stateDigest(cp) !== n.digest) problems.push(`节点 ${n.id} 的检查点摘要与记录不符`);
        }
      }
      if (b.headNodeId && !b.nodes.some((n) => n.id === b.headNodeId)) {
        problems.push(`分支 ${bid} 的 headNodeId 不存在`);
      }
    }
    if (this.view.nodeId && !this.nodeById.has(this.view.nodeId)) {
      problems.push(`回退视图节点 ${this.view.nodeId} 不存在`);
    }
    for (const w of this.watches) {
      if (w.type === 'regEq' && (![0, 1, 2, 3].includes(w.reg) || w.value < 0 || w.value > WORD_MASK)) {
        problems.push(`观察点 ${w.id} 参数非法`);
      }
      if (w.type === 'memChange' && (w.addr < 0 || w.addr > 255)) problems.push(`观察点 ${w.id} 地址非法`);
    }
    return problems;
  }

  /** 恢复后按保存的回退位置重建机器态（校验失败会置 corruption 并抛错）。 */
  restoreViewMachine(): MachineState {
    this.assertHealthy();
    const stats = this.reconstruct(this.view);
    this.current = stats.machine;
    this.lastNav = stats;
    return stats.machine;
  }
}

function createZeroInitial(): MachineState {
  return {
    regs: [0, 0, 0, 0],
    mem: new Array<number>(256).fill(0),
    pc: 0,
    steps: 0,
    halted: false,
    fetchError: null,
  };
}

function clampInterval(n: number): number {
  if (!Number.isFinite(n)) return 64;
  return Math.max(1, Math.min(100_000, Math.floor(n)));
}
