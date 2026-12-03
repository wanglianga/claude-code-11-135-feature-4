import { describe, expect, it } from 'vitest';
import { assemble } from './assembler';
import { compileBlocks } from './blocks';
import { createInitialMachine, stepCompiled, stepDecode } from './engine';
import {
  HistoryBindError,
  HistoryCorruptionError,
  HistorySegment,
} from './history';
import {
  REVERSE_MEM7_SOURCE,
  REVERSE_THOUSAND_SOURCE,
  WRAP_CHECK_SOURCE,
} from './presets';
import { Studio } from './studio';
import { LoadedProgram, MachineState, StepResult } from './types';

function loadProgram(source: string): LoadedProgram {
  const r = assemble(source);
  if (!r.ok) throw new Error(`装配失败：${r.errors.map((e) => `${e.line}:${e.message}`).join('；')}`);
  return r.program;
}

/** 用逐条解码路径把段从初态记录到 HALT/取指；返回每步结果。 */
function recordDecodeAll(seg: HistorySegment, program: LoadedProgram): StepResult[] {
  const results: StepResult[] = [];
  let machine: MachineState = seg.currentMachine;
  for (let guard = 0; guard < 5_000_000; guard++) {
    const result = stepDecode(program, machine);
    if (result.kind === 'fetch') break;
    seg.recordStep(result);
    results.push(result);
    machine = result.machine;
    if (machine.halted) break;
  }
  return results;
}

/** 用块编译路径记录（双路等价测试的单元辅助）。 */
function recordBlocksAll(seg: HistorySegment, program: LoadedProgram): StepResult[] {
  const compiled = compileBlocks(program);
  const results: StepResult[] = [];
  let machine: MachineState = seg.currentMachine;
  for (let guard = 0; guard < 5_000_000; guard++) {
    const result = stepCompiled(compiled, machine);
    if (result.kind === 'fetch') break;
    seg.recordStep(result);
    results.push(result);
    machine = result.machine;
    if (machine.halted) break;
  }
  return results;
}

/** 权威参考：从装载初态执行 n 条指令后的机器态。 */
function referenceAfter(program: LoadedProgram, n: number): MachineState {
  let machine = createInitialMachine();
  for (let i = 0; i < n; i++) {
    const result = stepDecode(program, machine);
    if (result.kind === 'fetch') throw new Error('参考执行意外取指越界');
    machine = result.machine;
  }
  return machine;
}

describe('反向历史 · 内存7：0→1、再写1、再写2（写入 vs 值改变）', () => {
  const program = loadProgram(REVERSE_MEM7_SOURCE);

  it('三步 STORE 全部入历史，同值写标记 changed=false；HALT 也是可回退步骤', () => {
    const seg = new HistorySegment(program, { mode: 'delta', interval: 64 });
    const results = recordDecodeAll(seg, program);

    expect(results).toHaveLength(6);
    const view = seg.describe();
    expect(view.metrics.instructionNodes).toBe(6);
    expect(seg.branches.main.nodes[5]?.op).toBe('HALT');
    expect(seg.branches.main.nodes[5]?.stopReason).toBe('halt');

    const writes = seg.listWrites(7);
    expect(writes.map((w) => [w.seq, w.from, w.to, w.changed])).toEqual([
      [2, 0, 1, true],
      [3, 1, 1, false],
      [5, 1, 2, true],
    ]);
    // 每个写记录都带源寄存器身份
    expect(seg.branches.main.nodes[1]?.memWrites[0]?.rs).toBe(0);
  });

  it('在第 3 步（重复写 1）回看：上次写入命中同值 STORE(#3)，上次改变命中 0→1(#2)', () => {
    const seg = new HistorySegment(program, { mode: 'delta', interval: 64 });
    recordDecodeAll(seg, program);

    const nav = seg.seekSeq(3);
    expect(nav.machine).toEqual(referenceAfter(program, 3));
    expect(nav.machine.mem[7]).toBe(1);
    // 前 64 步内没有间隔检查点，差分跳转从 cp:initial 重放 3 条
    expect(nav.nav.via).toBe('replay');
    expect(nav.nav.replayed).toBe(3);
    expect(nav.nav.checkpointSeq).toBe(0);

    const lastWrite = seg.findLastWrite(7);
    const lastChange = seg.findLastMemChange(7);
    expect(lastWrite?.seq).toBe(3);
    expect(lastWrite?.changed).toBe(false);
    expect(lastWrite?.from).toBe(1);
    expect(lastWrite?.to).toBe(1);
    expect(lastChange?.seq).toBe(2);
    expect(lastChange?.changed).toBe(true);
    expect(lastChange?.from).toBe(0);
    expect(lastChange?.to).toBe(1);
    expect(lastWrite?.nodeId).not.toBe(lastChange?.nodeId);
  });

  it('在最终态查询：上次写入与上次改变都指向写 2 的第 5 步', () => {
    const seg = new HistorySegment(program, { mode: 'delta' });
    recordDecodeAll(seg, program);
    expect(seg.findLastWrite(7)?.seq).toBe(5);
    expect(seg.findLastMemChange(7)?.seq).toBe(5);
    expect(seg.findLastRegConst(0, 2)?.seq).toBe(4); // MOV R0,2 是 R0=2 的实际写入步
    expect(seg.findLastRegConst(0, 1)?.seq).toBe(1); // MOV R0,1
    expect(seg.findLastRegConst(2, 0)).toBeNull(); // R2 从未被写为 0 的转移（初态不算命中）
  });

  it('回一步用旧值逆推：HALT(#6) 可回退到 #5，且逐态与参考一致；向前重放回到头部', () => {
    const seg = new HistorySegment(program, { mode: 'delta' });
    recordDecodeAll(seg, program);

    seg.seekSeq(6); // HALT 步
    const back5 = seg.back();
    expect(back5?.nav.via).toBe('inverse');
    expect(back5?.machine.halted).toBe(false);
    expect(back5?.machine.pc).toBe(5);
    expect(back5?.machine.mem[7]).toBe(2);
    expect(back5?.machine).toEqual(referenceAfter(program, 5));

    const back4 = seg.back();
    expect(back4?.machine).toEqual(referenceAfter(program, 4));
    expect(back4?.machine.regs[0]).toBe(2);
    expect(back4?.machine.mem[7]).toBe(1);

    // 再回退到 #2 后，向前重放应推进 4 个节点（#3..#6）回到 HALT 终态
    seg.seekSeq(2);
    const replay = seg.replayToHead();
    expect(replay.advanced).toBe(4);
    expect(replay.machine).toEqual(referenceAfter(program, 6));
    expect(replay.machine.halted).toBe(true);
    expect(seg.describe().position.seq).toBe(6);

    // 已在初态时回退返回 null
    seg.seekSeq(0);
    expect(seg.back()).toBeNull();
  });

  it('快照模式跳转直接恢复完整快照，重放指令数为 0，状态同样精确', () => {
    const seg = new HistorySegment(program, { mode: 'snapshot' });
    recordDecodeAll(seg, program);
    const nav = seg.seekSeq(3);
    expect(nav.nav.via).toBe('snapshot');
    expect(nav.nav.replayed).toBe(0);
    expect(nav.machine).toEqual(referenceAfter(program, 3));
    expect(seg.verifyFullLineage().checked).toBe(6);
  });
});

describe('反向历史 · 千步只写一个地址 + 跳第 537 步的保存量与重放数', () => {
  const program = loadProgram(REVERSE_THOUSAND_SOURCE);

  it('差分模式：1000 步仅写地址 7；跳 #537 从检查点 #512 重放 25 条，状态与参考一致', () => {
    const seg = new HistorySegment(program, { mode: 'delta', interval: 64 });
    const results = recordDecodeAll(seg, program);
    expect(results).toHaveLength(1000);
    expect(seg.describe().metrics.instructionNodes).toBe(1000);

    const writtenAddrs = new Set<number>();
    for (const node of seg.branches.main.nodes) {
      for (const w of node.memWrites) writtenAddrs.add(w.addr);
    }
    expect([...writtenAddrs]).toEqual([7]);
    expect(seg.branches.main.nodes.filter((n) => n.kind === 'instruction' && n.op === 'STORE')).toHaveLength(332);

    const bytesDelta = seg.serializedBytes();
    const nav = seg.seekSeq(537);
    // 537 = 64*8 + 25：最近间隔检查点是 #512
    expect(nav.nav.via).toBe('replay');
    expect(nav.nav.checkpointSeq).toBe(512);
    expect(nav.nav.replayed).toBe(25);
    expect(nav.machine).toEqual(referenceAfter(program, 537));

    const verify = seg.verifyFullLineage();
    expect(verify.checked).toBe(1000);
    expect(verify.finalSteps).toBe(1000);

    // 记录“历史保存量”（精确序列化字节）供 README/面板核对
    console.info(
      `[metric] delta(interval=64) 1000步单地址：历史序列化 ${bytesDelta} B ≈ ${(bytesDelta / 1024).toFixed(1)} KB；` +
        `跳 #537：检查点 #${nav.nav.checkpointSeq}，引擎重放 ${nav.nav.replayed} 条`,
    );
  });

  it('快照模式：同样序列保存量更大，跳 #537 零重放；两种策略都能还原同一状态', () => {
    const delta = new HistorySegment(program, { mode: 'delta', interval: 64 });
    recordDecodeAll(delta, program);
    const bytesDelta = delta.serializedBytes();

    const snapshot = new HistorySegment(program, { mode: 'snapshot' });
    recordDecodeAll(snapshot, program);
    const bytesSnapshot = snapshot.serializedBytes();

    const navSnap = snapshot.seekSeq(537);
    expect(navSnap.nav.via).toBe('snapshot');
    expect(navSnap.nav.replayed).toBe(0);
    expect(navSnap.machine).toEqual(referenceAfter(program, 537));

    const navDelta = delta.seekSeq(537);
    expect(navDelta.machine).toEqual(navSnap.machine);
    expect(bytesDelta).toBeLessThan(bytesSnapshot);
    console.info(
      `[metric] snapshot 1000步：历史序列化 ${bytesSnapshot} B ≈ ${(bytesSnapshot / 1024).toFixed(1)} KB；` +
        `delta/snapshot 体积比 ${(bytesDelta / bytesSnapshot).toFixed(3)}`,
    );
  });
});

describe('反向历史 · 两路执行序列还原完全相同的 PC/寄存器/内存/停止原因', () => {
  it('Studio 逐条解码与基本块编译跑到 HALT 后，逐步骤摘要与任意跳转状态完全一致', async () => {
    const runStudio = async (mode: 'decode' | 'blocks'): Promise<Studio> => {
      const st = new Studio();
      st.loadSource(REVERSE_THOUSAND_SOURCE, 'thousand');
      st.setMode(mode);
      st.setSpeedMs(0);
      st.setBudget(1_000_000);
      await st.run();
      return st;
    };
    const [decodeStudio, blocksStudio] = await Promise.all([runStudio('decode'), runStudio('blocks')]);

    expect(decodeStudio.snap.debug.status).toBe('halted');
    expect(blocksStudio.snap.debug.status).toBe('halted');
    expect(decodeStudio.snap.machine).toEqual(blocksStudio.snap.machine);

    const hd = decodeStudio.history!;
    const hb = blocksStudio.history!;
    expect(hd.describe().metrics.instructionNodes).toBe(1000);
    expect(hb.describe().metrics.instructionNodes).toBe(1000);
    expect(hd.branches.main.nodes.map((n) => n.digest)).toEqual(hb.branches.main.nodes.map((n) => n.digest));
    expect(hd.branches.main.nodes.at(-1)?.stopReason).toBe('halt');
    expect(hb.branches.main.nodes.at(-1)?.stopReason).toBe('halt');

    for (const seq of [0, 1, 63, 64, 192, 512, 537, 999, 1000]) {
      const md = hd.seekSeq(seq).machine;
      const mb = hb.seekSeq(seq).machine;
      expect(md).toEqual(mb);
      expect(md).toEqual(referenceAfter(loadProgram(REVERSE_THOUSAND_SOURCE), seq));
    }
  });

  it('直接用两条引擎路径喂同一历史段，节点摘要序列一致', () => {
    const program = loadProgram(REVERSE_MEM7_SOURCE);
    const a = new HistorySegment(program, { mode: 'snapshot' });
    const b = new HistorySegment(program, { mode: 'snapshot' });
    recordDecodeAll(a, program);
    recordBlocksAll(b, program);
    expect(a.branches.main.nodes.map((n) => n.digest)).toEqual(b.branches.main.nodes.map((n) => n.digest));
    expect(a.seekSeq(3).machine).toEqual(b.seekSeq(3).machine);
  });
});

describe('反向历史 · 回退补丁开新分支，旧未来只读保留', () => {
  const program = loadProgram(REVERSE_MEM7_SOURCE);

  it('段级：#3 处补丁产生 patch 节点与新分支；main 的旧未来 6 步原样保留；新分支续跑携带补丁旧值链', () => {
    const seg = new HistorySegment(program, { mode: 'delta', interval: 64 });
    recordDecodeAll(seg, program);
    seg.seekSeq(3);

    const patch = seg.applyPatch([
      { kind: 'mem', addr: 7, value: 42 },
      { kind: 'reg', index: 0, value: 9 },
    ]);
    expect(patch.node.kind).toBe('patch');
    expect(patch.node.patch?.edits).toHaveLength(2);
    expect(seg.view.branchId).not.toBe('main');
    expect(seg.branches.main.nodes).toHaveLength(6);
    expect(seg.branches.main.nodes.at(-1)?.op).toBe('HALT');

    // 旧未来仍可只读查看：main 头部是 HALT 终态 mem7=2
    const oldHead = seg.viewBranchHead('main');
    expect(oldHead.machine.halted).toBe(true);
    expect(oldHead.machine.mem[7]).toBe(2);

    // 回到新分支的补丁点，再从补丁态继续执行 3 条指令（MOV R0,2 / STORE / HALT）
    seg.viewBranchHead(patch.branch.id);
    let machine = seg.currentMachine;
    for (let i = 0; i < 3; i++) {
      const r = stepDecode(program, machine);
      seg.recordStep(r);
      machine = r.machine;
    }
    const newBranch = seg.branches[patch.branch.id];
    expect(newBranch.nodes.map((n) => n.kind)).toEqual(['patch', 'instruction', 'instruction', 'instruction']);
    // 新分支的 STORE 记录到补丁值 42 作为旧值（不能靠当前内存反推）
    const newStore = newBranch.nodes.find((n) => n.seq === 5 && n.op === 'STORE')!;
    expect(newStore.memWrites[0].from).toBe(42);
    expect(newStore.memWrites[0].to).toBe(2);
    // main 同步骤的旧值链仍是 1→2，两支互不污染
    const mainStore = seg.branches.main.nodes.find((n) => n.seq === 5 && n.op === 'STORE')!;
    expect(mainStore.memWrites[0].from).toBe(1);
    expect(mainStore.memWrites[0].to).toBe(2);

    // 全路径校验覆盖祖先 main 的前 3 步 + 新分支 4 节点 = 7；main 自身仍为 6 步
    expect(seg.verifyFullLineage(patch.branch.id).checked).toBe(7);
    expect(seg.verifyFullLineage('main').checked).toBe(6);
  });

  it('Studio 级：补丁新分支重新执行仍受预算与断点约束', async () => {
    const st = new Studio();
    st.loadSource(REVERSE_MEM7_SOURCE, 'mem7');
    st.setSpeedMs(0);
    st.setBudget(100);
    await st.run();
    expect(st.snap.debug.status).toBe('halted');

    st.historySeek(3);
    expect(st.snap.machine.mem[7]).toBe(1);
    st.historyApplyPatch([{ kind: 'mem', addr: 7, value: 42 }]);
    expect(st.snap.machine.mem[7]).toBe(42);
    expect(st.snap.historyView?.branches).toHaveLength(2);

    // 预算 1：补丁后只执行第一条 MOV（#3→#4）即预算暂停
    st.setBudget(1);
    await st.run();
    expect(st.snap.debug.reason?.kind).toBe('budget');
    expect(st.snap.machine.steps).toBe(4);
    expect(st.snap.machine.pc).toBe(4);

    // 在第 9 行 STORE 设断点，调高预算继续：断点在 STORE 前命中（补丁值 42 仍在）
    st.toggleBreakpoint(9);
    st.setBudget(100);
    await st.run();
    expect(st.snap.debug.reason?.kind).toBe('breakpoint');
    expect(st.snap.debug.reason?.line).toBe(9);
    expect(st.snap.machine.steps).toBe(4);
    expect(st.snap.machine.mem[7]).toBe(42);

    // 绕过本次断点继续：STORE 把 42 覆盖为 2，随后 HALT
    await st.run();
    expect(st.snap.debug.status).toBe('halted');
    expect(st.snap.machine.mem[7]).toBe(2);
    const newBranchId = st.snap.historyView?.branches.find((b) => !b.isRoot)?.id;
    const nb = st.history!.branches[newBranchId!];
    const store = nb.nodes.find((n) => n.op === 'STORE' && n.seq === 5)!;
    expect(store.memWrites[0].from).toBe(42);
  });
});

describe('反向历史 · 保存/恢复后分支树、补丁、观察命中与回退状态一致', () => {
  const program = loadProgram(REVERSE_MEM7_SOURCE);

  it('HistorySegment JSON 往返：视图位置、分支树、补丁、观察命中全部一致且可重查', () => {
    const seg = new HistorySegment(program, { mode: 'delta', interval: 64 });
    recordDecodeAll(seg, program);
    seg.seekSeq(3);
    const wReg = seg.addWatch({ type: 'regEq', reg: 0, value: 1 });
    const wMem = seg.addWatch({ type: 'memChange', addr: 7 });
    expect(wReg.lastHit?.seq).toBe(1);
    expect(wMem.lastHit?.seq).toBe(2);

    const patch = seg.applyPatch([{ kind: 'mem', addr: 7, value: 42 }]);
    const savedView = { ...seg.view };
    const savedMachine = seg.currentMachine;
    const savedHitIds = seg.watches.map((w) => w.lastHit?.nodeId ?? null);

    const restored = HistorySegment.fromJSON(JSON.parse(JSON.stringify(seg.toJSON())), program);
    expect(restored.corruption).toBeNull();
    const machine = restored.restoreViewMachine();
    expect(machine).toEqual(savedMachine);
    expect(restored.view).toEqual(savedView);
    expect(Object.keys(restored.branches).sort()).toEqual(['b1', 'main']);
    expect(restored.branches[patch.branch.id].parentBranchId).toBe('main');
    expect(restored.branches[patch.branch.id].forkNodeId).toBe(seg.branches[patch.branch.id].forkNodeId);
    expect(
      restored.branches[patch.branch.id].nodes.some((n) => n.kind === 'patch' && n.patch?.edits[0]?.to === 42),
    ).toBe(true);
    expect(restored.watches).toHaveLength(2);
    expect(restored.watches.map((w) => w.lastHit?.nodeId ?? null)).toEqual(savedHitIds);
    // 恢复后重新查询命中同一节点
    for (const w of restored.watches) {
      const hit = restored.checkWatch(w.id);
      expect(hit?.nodeId).toBe(w.lastHit?.nodeId);
    }
    // 回退状态可用：从补丁步回退到分叉点 #3
    const back = restored.back();
    expect(back?.machine).toEqual(referenceAfter(program, 3));
  });

  it('Studio + IndexedDB 存档/恢复携带完整历史，恢复后可回退且状态与保存时一致', async () => {
    const st = new Studio();
    st.loadSource(REVERSE_MEM7_SOURCE, 'mem7-save');
    st.setSpeedMs(0);
    st.setBudget(100);
    await st.run();
    expect(st.snap.debug.status).toBe('halted');

    const rec = await st.saveCurrent('反向历史存档');
    expect(rec).not.toBeNull();
    expect(rec!.history).toBeTruthy();
    expect(rec!.history?.branches.main.nodes).toHaveLength(6);

    const st2 = new Studio();
    const restoredRec = await st2.restoreSession(rec!.id);
    expect(restoredRec).not.toBeNull();
    expect(st2.snap.machine).toEqual(st.snap.machine);
    expect(st2.snap.historyView?.metrics.instructionNodes).toBe(6);
    expect(st2.snap.debug.status).toBe('halted');

    st2.historyBack(); // 从 HALT #6 回退到 #5
    expect(st2.snap.machine.halted).toBe(false);
    expect(st2.snap.machine.pc).toBe(5);
    expect(st2.snap.machine.mem[7]).toBe(2);
    expect(st2.snap.debug.reason?.kind).toBe('reverse');
  });
});

describe('反向历史 · 删除分支不破坏共享检查点的另一支', () => {
  it('删除分叉分支只回收独占检查点；主分支与兄弟分支经祖先共享的检查点仍可重建', () => {
    const program = loadProgram(REVERSE_THOUSAND_SOURCE);
    const seg = new HistorySegment(program, { mode: 'delta', interval: 64 });
    recordDecodeAll(seg, program);

    const main192 = seg.branches.main.nodes.find((n) => n.seq === 192 && n.kind === 'instruction')!;
    seg.seekNode(main192.id);
    const branchA = seg.applyPatch([{ kind: 'mem', addr: 7, value: 111 }]);

    seg.seekNode(main192.id);
    const branchB = seg.applyPatch([{ kind: 'mem', addr: 7, value: 222 }]);
    // B 上再执行 5 条指令到 #197
    let machine = seg.currentMachine;
    for (let i = 0; i < 5; i++) {
      const r = stepDecode(program, machine);
      seg.recordStep(r);
      machine = r.machine;
    }
    expect(seg.branches[branchB.branch.id].nodes).toHaveLength(6);

    const sharedCpId = `cp-${main192.id}`;
    expect(seg.cps[sharedCpId]).toBeTruthy();
    const cpACountBefore = Object.keys(seg.cps).length;

    const result = seg.deleteBranch(branchA.branch.id);
    expect(result.deleted).toContain(branchA.branch.id);
    expect(result.removedCheckpoints).toBeGreaterThanOrEqual(1);
    // 主分支 #192 检查点被 main 节点引用，必须保留
    expect(seg.cps[sharedCpId]).toBeTruthy();
    expect(Object.keys(seg.cps).length).toBeLessThan(cpACountBefore);
    // 兄弟分支 B 仍可跳转到 #197（从 B 补丁检查点重放 5 条）并全路径校验：
    // 路径 = main 到分叉点 #192 的 192 个指令节点 + B 的补丁与 5 个指令 = 198
    const nav = seg.seekSeq(197, branchB.branch.id);
    expect(nav.nav.replayed).toBe(5);
    expect(nav.machine.steps).toBe(197);
    expect(seg.verifyFullLineage(branchB.branch.id).checked).toBe(192 + 6);
    expect(seg.verifyFullLineage('main').checked).toBe(1000);
    // 根分支不可删除
    expect(() => seg.deleteBranch('main')).toThrow(/根分支/);
  });
});

describe('反向历史 · 旧值/摘要不符时标记损坏并停止', () => {
  const program = loadProgram(REVERSE_MEM7_SOURCE);

  it('篡改 delta 记录的 STORE 旧值：跳转重放写集校验失败并置 corruption', () => {
    const seg = new HistorySegment(program, { mode: 'delta', interval: 64 });
    recordDecodeAll(seg, program);
    const data = seg.toJSON();
    const node3 = data.branches.main.nodes.find((n) => n.seq === 3)!;
    node3.memWrites[0].from = 999; // 破坏“再写1”的前值

    const bad = HistorySegment.fromJSON(data, program);
    expect(bad.corruption).toBeNull(); // 结构校验不覆盖 delta 旧值链
    expect(() => bad.seekSeq(3)).toThrow(HistoryCorruptionError);
    expect(bad.corruption).not.toBeNull();
    expect(bad.corruption?.reason).toContain('旧值');
    // 损坏后导航/记录被拒绝，不用近似状态继续
    expect(() => bad.back()).toThrow(HistoryCorruptionError);
  });

  it('篡改快照检查点：fromJSON 结构/摘要校验直接标记损坏，恢复被拒绝', () => {
    const seg = new HistorySegment(program, { mode: 'snapshot' });
    recordDecodeAll(seg, program);
    const data = seg.toJSON();
    const node5 = data.branches.main.nodes.find((n) => n.seq === 5)!;
    data.cps[node5.cpId!].mem[7] = 12345;

    const bad = HistorySegment.fromJSON(data, program);
    expect(bad.corruption).not.toBeNull();
    expect(bad.corruption?.reason).toContain('摘要');
    expect(() => bad.restoreViewMachine()).toThrow(HistoryCorruptionError);
  });

  it('Studio 控制器遇到历史校验失败：进入 history 错误暂停且拒绝继续导航', () => {
    const st = new Studio();
    st.loadSource(REVERSE_MEM7_SOURCE, 'mem7');
    st.stepOnce();
    st.stepOnce(); // #2 停在 STORE 后
    const node2 = st.history!.branches.main.nodes.find((n) => n.seq === 2)!;
    node2.memWrites[0].from = 777; // 内存中破坏旧值

    st.historySeek(2);
    expect(st.snap.debug.status).toBe('error');
    expect(st.snap.debug.reason?.kind).toBe('history');

    // 损坏后再回退也只会维持错误态
    st.historyBack();
    expect(st.snap.debug.reason?.kind).toBe('history');
  });
});

describe('反向历史 · 历史段绑定装载映像与初态', () => {
  it('用另一程序身份的存档数据重建被拒绝（旧源码位置不套到新程序）', () => {
    const p1 = loadProgram(REVERSE_MEM7_SOURCE);
    const p2 = loadProgram(WRAP_CHECK_SOURCE);
    const seg = new HistorySegment(p1);
    recordDecodeAll(seg, p1);
    expect(() => HistorySegment.fromJSON(seg.toJSON(), p2)).toThrow(HistoryBindError);
  });

  it('Studio 重装另开记录：新段节点数为 0，旧地址查询为空', () => {
    const st = new Studio();
    st.loadSource(REVERSE_MEM7_SOURCE, 'mem7');
    st.stepOnce();
    expect(st.history?.program.id).toBe(loadProgram(REVERSE_MEM7_SOURCE).id);
    expect(st.snap.historyView?.metrics.instructionNodes).toBe(1);

    st.loadSource(WRAP_CHECK_SOURCE, 'wrap');
    expect(st.history?.program.id).toBe(loadProgram(WRAP_CHECK_SOURCE).id);
    expect(st.snap.historyView?.metrics.instructionNodes).toBe(0);
    expect(st.history?.findLastWrite(7)).toBeNull();
    expect(st.snap.machine).toEqual(createInitialMachine());
  });
});
