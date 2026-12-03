import { useEffect, useState } from 'react';
import { Studio } from '../vm/studio';
import type { WatchHit, WatchRecord } from '../vm/history';
import { hex4 } from '../vm/util';

interface ReverseDebugPanelProps {
  studio: Studio;
  /** 来自内存详情“反向查该地址”的预填请求（nonce 变化触发一次查询） */
  prefill?: { addr: number; nonce: number } | null;
}

interface AddrQueryResult {
  addr: number;
  mode: 'write' | 'change';
  hit: WatchHit | null;
  writes: WatchHit[];
}

interface RegQueryResult {
  reg: number;
  value: number;
  hit: WatchHit | null;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

function HitCard({ hit, onJump, jumpLabel }: { hit: WatchHit; onJump: (nodeId: string) => void; jumpLabel?: string }) {
  return (
    <div className={`rd-hit rd-hit-${hit.changed === false ? 'same' : 'hit'}`}>
      <div className="rd-hit-head">
        <span className="rd-hit-seq">#{hit.seq}</span>
        <span className="rd-hit-kind">
          {hit.nodeKind === 'patch' ? '补丁步' : hit.nodeKind === 'anchor' ? '恢复锚点' : `指令 · ${hit.op ?? ''}`}
        </span>
        {hit.line ? <span className="rd-hit-loc">第 {hit.line} 行 · PC={hit.pc}</span> : null}
        <button type="button" className="btn btn-accent btn-sm rd-jump-btn" onClick={() => onJump(hit.nodeId)}>
          {jumpLabel ?? '跳到此步'}
        </button>
      </div>
      {hit.text ? <code className="rd-hit-text">{hit.text}</code> : null}
      <div className="rd-hit-detail">{hit.detail}</div>
    </div>
  );
}

/**
 * 反向调试页：步骤导航（回一步/跳转/向前重放）、地址写入与值改变查询、
 * 寄存器常量观察、补丁分叉、分支树管理、存储策略与历史统计/完整性校验。
 */
export function ReverseDebugPanel({ studio, prefill }: ReverseDebugPanelProps) {
  const s = studio.snap;
  const hv = s.historyView;

  const [seekText, setSeekText] = useState('');
  const [addrText, setAddrText] = useState(String(s.selectedAddr ?? 7));
  const [addrQuery, setAddrQuery] = useState<AddrQueryResult | null>(null);
  const [regSel, setRegSel] = useState('0');
  const [regValText, setRegValText] = useState('0');
  const [regQuery, setRegQuery] = useState<RegQueryResult | null>(null);
  const [watchType, setWatchType] = useState<'regEq' | 'memChange'>('memChange');
  const [watchReg, setWatchReg] = useState('0');
  const [watchValText, setWatchValText] = useState('0');
  const [watchAddrText, setWatchAddrText] = useState('7');
  const [patchKind, setPatchKind] = useState<'reg' | 'mem'>('mem');
  const [patchTargetText, setPatchTargetText] = useState('7');
  const [patchValueText, setPatchValueText] = useState('2');
  const [patchError, setPatchError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [intervalText, setIntervalText] = useState(String(hv?.checkpointInterval ?? 64));

  const running = s.debug.status === 'running';
  const corrupted = !!hv?.corrupted;
  const disabled = !hv || running || corrupted;

  // 内存详情入口：预填地址并自动做一次“上一次写入”查询
  useEffect(() => {
    if (!prefill || !hv) return;
    setAddrText(String(prefill.addr));
    runAddrQuery(prefill.addr, 'write');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.nonce]);

  if (!hv) {
    return <div className="tab-empty">尚未装载程序，没有反向历史。请先装载一个程序并执行若干指令。</div>;
  }

  function runAddrQuery(addr: number, mode: 'write' | 'change'): void {
    if (!Number.isInteger(addr) || addr < 0 || addr > 255) {
      studio.notify('error', '地址必须是 0..255 的整数。');
      return;
    }
    const hit = mode === 'write' ? studio.historyLastWrite(addr) : studio.historyLastMemChange(addr);
    const writes = studio.historyListWrites(addr);
    setAddrQuery({ addr, mode, hit, writes });
  }

  function runRegQuery(): void {
    const reg = Number(regSel);
    const value = Number(regValText);
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      studio.notify('error', '寄存器常量必须是 0..65535 的整数。');
      return;
    }
    const hit = studio.historyLastRegConst(reg, value);
    setRegQuery({ reg, value, hit });
  }

  function applyPatch(): void {
    setPatchError(null);
    const value = Number(patchValueText);
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      setPatchError('补丁值必须是 0..65535 的整数。');
      return;
    }
    if (patchKind === 'reg') {
      const index = Number(patchTargetText);
      if (![0, 1, 2, 3].includes(index)) {
        setPatchError('寄存器只能是 R0..R3（输入 0..3）。');
        return;
      }
      studio.historyApplyPatch([{ kind: 'reg', index, value }]);
    } else {
      const addr = Number(patchTargetText);
      if (!Number.isInteger(addr) || addr < 0 || addr > 255) {
        setPatchError('内存地址必须是 0..255 的整数。');
        return;
      }
      studio.historyApplyPatch([{ kind: 'mem', addr, value }]);
    }
  }

  function addWatch(): void {
    if (watchType === 'regEq') {
      const reg = Number(watchReg);
      const value = Number(watchValText);
      if (![0, 1, 2, 3].includes(reg) || !Number.isInteger(value) || value < 0 || value > 65535) {
        studio.notify('error', '观察条件非法：寄存器 R0..R3，常量 0..65535。');
        return;
      }
      studio.historyAddWatch({ type: 'regEq', reg: reg as 0 | 1 | 2 | 3, value });
    } else {
      const addr = Number(watchAddrText);
      if (!Number.isInteger(addr) || addr < 0 || addr > 255) {
        studio.notify('error', '观察地址必须是 0..255 的整数。');
        return;
      }
      studio.historyAddWatch({ type: 'memChange', addr });
    }
  }

  function applyInterval(): void {
    const n = Number(intervalText);
    const current = studio.snap.historyView;
    if (!Number.isInteger(n) || n < 1 || n > 100000) {
      studio.notify('error', '检查点间隔必须是 1..100000 的整数。');
      setIntervalText(String(current?.checkpointInterval ?? 64));
      return;
    }
    studio.historySetStorageMode(current?.storageMode ?? 'delta', n);
  }

  const nav = hv.lastNav;

  return (
    <div className="rd-panel">
      {hv.corrupted ? (
        <div className="rd-corrupt" role="alert">
          <b>历史已损坏并停止：</b>
          <span>{hv.corrupted.reason}</span>
          <span className="rd-corrupt-hint">请点击工具栏“重置”或重新装载程序，另开一段绑定当前映像的历史。</span>
        </div>
      ) : null}

      {/* 当前位置 + 步骤导航 */}
      <section className="rd-section">
        <div className="rd-section-head">
          <h3>步骤导航</h3>
          <span className="rd-bind" title="历史段绑定的装载映像身份">
            绑定 {hv.programId} / {hv.sourceHash}
          </span>
        </div>
        <div className="rd-position">
          <span className={`rd-pos-dot rd-pos-${hv.position.nodeKind ?? 'initial'}`} />
          <div className="rd-position-copy">
            <div className="rd-position-label">{hv.position.label}</div>
            <div className="rd-position-sub">
              当前分支：{hv.position.branchName} · 分支头部 #
              {hv.branches.find((b) => b.id === hv.position.branchId)?.headSeq ?? 0}
            </div>
          </div>
        </div>
        <div className="rd-transport">
          <button type="button" className="btn btn-sm" disabled={disabled || !hv.canBack} onClick={() => studio.historyBack()} title="用本步记录的旧值逆推到上一步（HALT 也可回退）">
            ⏮ 回一步
          </button>
          <button type="button" className="btn btn-sm" disabled={disabled || !hv.canForward} onClick={() => studio.historyForward()} title="沿当前分支已记录路径前进一步">
            前进一步 ⏭
          </button>
          <button type="button" className="btn btn-sm btn-accent" disabled={disabled || !hv.canForward} onClick={() => studio.historyReplayToHead()} title="把当前位置到分支头部的已记录步骤全部重放并校验">
            ⏩ 向前重放到最新
          </button>
          <div className="rd-seek">
            <input
              className="num-input rd-seek-input"
              type="number"
              min={0}
              value={seekText}
              placeholder={`步骤号 0..${hv.headSeq}`}
              onChange={(e) => setSeekText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && seekText.trim() !== '') studio.historySeek(Number(seekText));
              }}
              aria-label="跳转到指定已记录步骤号"
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={disabled || seekText.trim() === ''}
              onClick={() => studio.historySeek(Number(seekText))}
            >
              跳到该步
            </button>
          </div>
        </div>
        {nav ? (
          <div className="rd-nav-stats">
            最近导航：目标 <b>#{nav.targetSeq}</b> · 方式 <b>{viaLabel(nav.via)}</b>
            {nav.replayed > 0 ? (
              <>
                {' '}
                · 从检查点 <b>#{nav.checkpointSeq}</b> 引擎重放 <b className="rd-replay-count">{nav.replayed}</b> 条指令
              </>
            ) : nav.via === 'inverse' ? (
              <> · 旧值逆推 0 条重放</>
            ) : nav.via === 'snapshot' ? (
              <> · 直接恢复完整快照，0 条重放</>
            ) : nav.via === 'delta' ? (
              <> · 增量记录前向应用，0 条引擎重放</>
            ) : null}
            <span className="rd-verify-ok">· 摘要/旧值校验通过 ✓</span>
          </div>
        ) : (
          <div className="rd-nav-stats rd-nav-empty">还没有导航记录：执行指令后即可回退；跳转到远处时差分模式会从间隔检查点重放并统计指令数。</div>
        )}
      </section>

      {/* 存储策略与统计 */}
      <section className="rd-section">
        <div className="rd-section-head">
          <h3>历史保存策略与容量</h3>
          <button type="button" className="btn btn-ghost btn-sm" disabled={disabled} onClick={() => studio.historyVerify()}>
            校验整条分支
          </button>
        </div>
        <div className="rd-storage-row">
          <label className="rd-radio">
            <input
              type="radio"
              name="rd-storage"
              checked={hv.storageMode === 'delta'}
              disabled={!hv}
              onChange={() => studio.historySetStorageMode('delta')}
            />
            <span>写集旧值 + 间隔检查点（省历史；跳远需从检查点重放）</span>
          </label>
        </div>
        <div className="rd-storage-row">
          <label className="rd-radio">
            <input
              type="radio"
              name="rd-storage"
              checked={hv.storageMode === 'snapshot'}
              disabled={!hv}
              onChange={() => studio.historySetStorageMode('snapshot')}
            />
            <span>每步完整机器快照（回退直接；只动寄存器的循环也复制 256 格内存）</span>
          </label>
          <label className="rd-interval-field">
            检查点间隔
            <input
              className="num-input"
              type="number"
              min={1}
              max={100000}
              value={intervalText}
              onChange={(e) => setIntervalText(e.target.value)}
              onBlur={applyInterval}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
              aria-label="差分模式检查点间隔（步）"
            />
            步
          </label>
        </div>
        <div className="rd-metrics">
          <span><b>{hv.metrics.instructionNodes}</b> 指令步</span>
          <span><b>{hv.metrics.patchNodes}</b> 补丁步</span>
          <span><b>{hv.metrics.branchCount}</b> 分支</span>
          <span><b>{hv.metrics.checkpointStates}</b> 检查点快照</span>
          <span title="节点记录与检查点 JSON 的增量记账字节数">历史载荷约 <b>{formatBytes(hv.metrics.storedBytes)}</b></span>
        </div>
      </section>

      {/* 地址写入 / 值改变查询 */}
      <section className="rd-section">
        <div className="rd-section-head">
          <h3>按地址追溯写入</h3>
          <span className="rd-hint">STORE 写相同值也算一次写入，但不算值改变</span>
        </div>
        <div className="rd-query-row">
          <label className="rd-field">
            地址
            <input
              className="num-input"
              type="number"
              min={0}
              max={255}
              value={addrText}
              onChange={(e) => setAddrText(e.target.value)}
              aria-label="要追溯的内存地址"
            />
          </label>
          <button type="button" className="btn btn-sm" disabled={disabled || addrText.trim() === ''} onClick={() => runAddrQuery(Number(addrText), 'write')}>
            找上一次实际写入
          </button>
          <button type="button" className="btn btn-sm" disabled={disabled || addrText.trim() === ''} onClick={() => runAddrQuery(Number(addrText), 'change')}>
            找上一次值改变
          </button>
        </div>
        {addrQuery ? (
          <div className="rd-query-result">
            <div className="rd-query-title">
              地址 [{addrQuery.addr}] 的{addrQuery.mode === 'write' ? '最近一次实际写入' : '最近一次值改变'}（沿当前回看路径）
            </div>
            {addrQuery.hit ? (
              <HitCard hit={addrQuery.hit} onJump={(id) => studio.historySeekNode(id)} />
            ) : (
              <div className="rd-no-hit">当前回看路径中没有找到匹配记录。可先“回一步”扩大回看范围，或切换到更早的分支/步骤。</div>
            )}
            {addrQuery.writes.length > 0 ? (
              <details className="rd-write-list" open={addrQuery.writes.length <= 6}>
                <summary>该地址全部 {addrQuery.writes.length} 次 STORE 写入（时间正序，点击行跳转；用于倒查第一次坏写入）</summary>
                <ul>
                  {addrQuery.writes.map((w) => (
                    <li key={w.nodeId + '-' + (w.addr)} className={`rd-write-row ${w.changed ? '' : 'is-same'}`}>
                      <button type="button" className="rd-write-jump" onClick={() => studio.historySeekNode(w.nodeId)}>
                        <span className="rd-write-seq">#{w.seq}</span>
                        <span className="rd-write-loc">L{w.line ?? '?'} · PC={w.pc ?? '?'}</span>
                        <code>{w.text}</code>
                        <span className="rd-write-vals">
                          {w.from ?? 0} → <b>{w.to ?? 0}</b>（{hex4(w.from ?? 0)}→{hex4(w.to ?? 0)}）
                        </span>
                        <span className={`rd-change-tag ${w.changed ? 'tag-changed' : 'tag-same'}`}>{w.changed ? '值改变' : '同值写入'}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
        ) : (
          <div className="rd-query-placeholder">
            例如内置「反向调试用例 · 内存7」：执行完后查地址 7 的两次查询都指向最后一次写 2；
            先“回一步”到第 3 步（重复写 1）再查询，<b>上一次写入</b>命中第 3 步的同值 STORE，
            而<b>上一次值改变</b>命中第 2 步的 0→1——两者由此区分。
          </div>
        )}

        <div className="rd-reg-query">
          <div className="rd-query-title">条件观察 · 寄存器等于常量的最近命中步</div>
          <div className="rd-query-row">
            <label className="rd-field">
              寄存器
              <select className="select rd-reg-select" value={regSel} onChange={(e) => setRegSel(e.target.value)} aria-label="观察寄存器">
                {[0, 1, 2, 3].map((r) => (
                  <option key={r} value={r}>R{r}</option>
                ))}
              </select>
            </label>
            <label className="rd-field">
              常量
              <input
                className="num-input"
                type="number"
                min={0}
                max={65535}
                value={regValText}
                onChange={(e) => setRegValText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') runRegQuery();
                }}
                aria-label="寄存器等于的常量"
              />
            </label>
            <button type="button" className="btn btn-sm" disabled={disabled || regValText.trim() === ''} onClick={runRegQuery}>
              查最近命中
            </button>
          </div>
          {regQuery ? (
            regQuery.hit ? (
              <HitCard hit={regQuery.hit} onJump={(id) => studio.historySeekNode(id)} />
            ) : (
              <div className="rd-no-hit">没有记录到 R{regQuery.reg} 等于 {regQuery.value} 的步骤。</div>
            )
          ) : null}
        </div>
      </section>

      {/* 观察点（持久化） */}
      <section className="rd-section">
        <div className="rd-section-head">
          <h3>观察点</h3>
          <span className="rd-hint">随存档保存；恢复后可重新查询命中</span>
        </div>
        <div className="rd-query-row rd-watch-form">
          <select className="select" value={watchType} onChange={(e) => setWatchType(e.target.value as 'regEq' | 'memChange')} aria-label="观察类型">
            <option value="memChange">地址值改变</option>
            <option value="regEq">寄存器等于常量</option>
          </select>
          {watchType === 'regEq' ? (
            <>
              <select className="select rd-reg-select" value={watchReg} onChange={(e) => setWatchReg(e.target.value)} aria-label="观察寄存器">
                {[0, 1, 2, 3].map((r) => (
                  <option key={r} value={r}>R{r}</option>
                ))}
              </select>
              <input className="num-input" type="number" min={0} max={65535} value={watchValText} onChange={(e) => setWatchValText(e.target.value)} aria-label="观察常量" />
            </>
          ) : (
            <input className="num-input" type="number" min={0} max={255} value={watchAddrText} onChange={(e) => setWatchAddrText(e.target.value)} aria-label="观察地址" />
          )}
          <button type="button" className="btn btn-primary btn-sm" disabled={disabled} onClick={addWatch}>
            添加观察
          </button>
        </div>
        {hv.watches.length === 0 ? (
          <div className="rd-query-placeholder">暂无观察点。添加后会在当前回退路径上求最近命中步并记录结果。</div>
        ) : (
          <ul className="rd-watch-list">
            {hv.watches.map((w: WatchRecord) => (
              <li key={w.id} className="rd-watch-item">
                <div className="rd-watch-main">
                  <code className="rd-watch-spec">{watchSpecText(w)}</code>
                  <div className={`rd-watch-hit ${w.lastHit ? (w.lastHit.changed === false ? 'is-same' : '') : 'is-none'}`}>
                    {w.lastHit ? w.lastHit.detail : '尚未命中'}
                  </div>
                </div>
                <div className="rd-watch-actions">
                  <button type="button" className="btn btn-ghost btn-sm" disabled={disabled} onClick={() => studio.historyCheckWatch(w.id)}>
                    重新查询
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm btn-danger-text" onClick={() => studio.historyRemoveWatch(w.id)}>
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 调试补丁与分支 */}
      <section className="rd-section">
        <div className="rd-section-head">
          <h3>回退补丁与分支</h3>
          <span className="rd-hint">改态即新增补丁步骤并 fork；旧未来只读保留</span>
        </div>
        <div className="rd-patch-form">
          <div className="rd-query-row">
            <select className="select" value={patchKind} onChange={(e) => setPatchKind(e.target.value as 'reg' | 'mem')} aria-label="补丁目标类型">
              <option value="mem">修改内存地址</option>
              <option value="reg">修改寄存器</option>
            </select>
            {patchKind === 'reg' ? (
              <select className="select rd-reg-select" value={patchTargetText} onChange={(e) => setPatchTargetText(e.target.value)} aria-label="补丁寄存器">
                {[0, 1, 2, 3].map((r) => (
                  <option key={r} value={r}>R{r}</option>
                ))}
              </select>
            ) : (
              <input className="num-input" type="number" min={0} max={255} value={patchTargetText} onChange={(e) => setPatchTargetText(e.target.value)} aria-label="补丁内存地址" />
            )}
            <input className="num-input" type="number" min={0} max={65535} value={patchValueText} onChange={(e) => setPatchValueText(e.target.value)} aria-label="补丁新值" />
            <button type="button" className="btn btn-run btn-sm" disabled={disabled} onClick={applyPatch}>
              应用补丁 · 开新分支
            </button>
          </div>
          {patchError ? <div className="rd-patch-error">{patchError}</div> : null}
          <p className="rd-form-hint">
            补丁只改寄存器/内存（不改 PC），作为明确的补丁步骤记入新分支并保存完整检查点；
            之后点“单步/继续”从补丁后的当前态执行，仍受指令预算与断点约束。
          </p>
        </div>

        <ul className="rd-branch-list">
          {hv.branches.map((b) => (
            <li key={b.id} className={`rd-branch-item ${b.isCurrent ? 'is-current' : ''}`}>
              <div className="rd-branch-main">
                <div className="rd-branch-name">
                  <span className={`rd-branch-dot ${b.isRoot ? 'dot-root' : 'dot-fork'}`} />
                  {b.name}
                  {b.isCurrent ? <span className="rd-current-badge">当前查看</span> : null}
                </div>
                <div className="rd-branch-meta">
                  {b.isRoot ? '根分支 · 原始执行序列' : `父分支 ${b.parentBranchId} · 自步骤 #${b.forkSeq} 分叉`}
                  {' · '}头部 #{b.headSeq} · {b.instructionCount} 指令步 / {b.nodeCount} 节点
                </div>
              </div>
              <div className="rd-branch-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => studio.historyViewBranch(b.id)} disabled={running}>
                  查看分支头
                </button>
                {!b.isRoot ? (
                  confirmDelete === b.id ? (
                    <>
                      <button type="button" className="btn btn-sm btn-danger-text" onClick={() => { studio.historyDeleteBranch(b.id); setConfirmDelete(null); }}>
                        确认删除？
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDelete(null)}>
                        取消
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-ghost btn-sm btn-danger-text" disabled={running} onClick={() => setConfirmDelete(b.id)}>
                      删除分支
                    </button>
                  )
                ) : null}
              </div>
            </li>
          ))}
        </ul>
        <p className="rd-form-hint">
          删除分支会连同其后代子树一起删除，并只回收不再被任何存活分支引用的检查点；
          与其他分支经祖先链共享的检查点（如分叉点之前的间隔快照）不受影响。
        </p>
      </section>
    </div>
  );
}

function viaLabel(via: string): string {
  switch (via) {
    case 'snapshot':
      return '完整快照直接恢复';
    case 'replay':
      return '检查点 + 引擎重放';
    case 'inverse':
      return '旧值逆推回退';
    case 'delta':
      return '增量记录前向应用';
    case 'initial':
      return '装载初态';
    default:
      return via;
  }
}

function watchSpecText(w: WatchRecord): string {
  return w.type === 'regEq' ? `R${w.reg} = ${w.value}` : `内存[${w.addr}] 值改变`;
}
