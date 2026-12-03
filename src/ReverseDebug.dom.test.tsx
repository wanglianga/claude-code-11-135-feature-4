// @vitest-environment jsdom
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';

// 与 App.dom.test.tsx 相同的浏览器桩：jsdom 无 Canvas/ResizeObserver/rAF 调度。
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function installBrowserShims(): void {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
  let rafId = 0;
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  (globalThis as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
    const id = ++rafId;
    const t = setTimeout(() => {
      timers.delete(id);
      cb(performance.now());
    }, 0);
    timers.set(id, t);
    return id;
  };
  (globalThis as unknown as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = (id) => {
    const t = timers.get(id);
    if (t) clearTimeout(t);
    else clearTimeout(id);
    timers.delete(id);
  };
  HTMLCanvasElement.prototype.getContext = function getContextStub() {
    return null;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
  installBrowserShims();
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
});

async function flush(ms = 80): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function normalized(text: string): string {
  return text.replace(/\s+/g, '');
}

function findButton(text: string): HTMLButtonElement {
  const wanted = normalized(text);
  const buttons = Array.from(document.querySelectorAll('button'));
  const found = buttons.find((b) => normalized(b.textContent ?? '').includes(wanted));
  if (!found) {
    throw new Error(`未找到按钮「${text}」；当前按钮：${buttons.map((b) => (b.textContent ?? '').trim()).join(' | ')}`);
  }
  return found as HTMLButtonElement;
}

function clickButton(text: string): void {
  act(() => {
    findButton(text).click();
  });
}

async function renderApp(): Promise<void> {
  await act(async () => {
    root!.render(createElement(App));
  });
  await flush(30);
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('反向调试面板 DOM 接线', () => {
  it('切换到“反向调试”页可见导航/策略/分支区域；单步后“回一步”把步数从 1 还原到 0', async () => {
    await renderApp();

    clickButton('反向调试');
    await flush(40);
    expect(document.body.textContent).toContain('步骤导航');
    expect(document.body.textContent).toContain('历史保存策略与容量');
    expect(document.body.textContent).toContain('回退补丁与分支');

    clickButton('单步'); // 默认回绕程序第 1 条 MOV R0,65535
    await flush(50);
    expect(document.querySelector('.step-counter b')?.textContent).toBe('1');

    clickButton('回一步');
    await flush(60);
    expect(document.querySelector('.step-counter b')?.textContent).toBe('0');
    expect(document.body.textContent).toContain('装载初态');
    // 回退横幅文案
    expect(document.body.textContent).toContain('反向调试定位');
  });

  it('内存7 用例跑到 HALT 后：地址 7 的“上一次写入”命中写 2 的 #5，点击跳到此步步数变 5', async () => {
    await renderApp();

    const select = document.querySelector<HTMLSelectElement>('select[aria-label="选择内置程序"]');
    expect(select).not.toBeNull();
    setSelectValue(select!, 'reverse-mem7');
    await flush(60);

    clickButton('连续运行');
    await flush(900); // 6 条 × 20ms 默认速度
    expect(document.body.textContent).toContain('HALT · 程序正常停止');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('6');

    clickButton('反向调试');
    await flush(50);
    clickButton('找上一次实际写入');
    await flush(60);

    const hit = document.querySelector('.rd-hit');
    expect(hit).not.toBeNull();
    expect(normalized(hit!.textContent ?? '')).toContain('#5');
    expect(hit!.textContent).toContain('STORE');
    expect(hit!.textContent).toContain('旧值 1 → 新值 2');

    const jumpBtn = hit!.querySelector<HTMLButtonElement>('button.rd-jump-btn');
    expect(jumpBtn).not.toBeNull();
    act(() => jumpBtn!.click());
    await flush(60);
    expect(document.querySelector('.step-counter b')?.textContent).toBe('5');
    expect(document.body.textContent).toContain('反向调试定位 · 步骤 #5');
  });

  it('补丁表单：对地址 7 应用补丁后出现新分支与补丁步骤，分支树显示 2 个分支', async () => {
    await renderApp();
    clickButton('反向调试');
    await flush(40);

    // 默认回绕程序只单步 2 次后回退到 #1 附近再补丁：直接在初态补丁也会 fork 自初态
    clickButton('单步');
    await flush(40);
    clickButton('回一步'); // 回到 #0 初态
    await flush(50);

    // 补丁表单默认类型=内存、目标=7、新值=2
    clickButton('应用补丁 · 开新分支');
    await flush(60);
    expect(document.body.textContent).toContain('调试补丁 #1');
    expect(document.body.textContent).toContain('分支 1（自步骤 #0 分叉）');
    const branchItems = document.querySelectorAll('.rd-branch-item');
    expect(branchItems).toHaveLength(2);
    // 内存详情/内存图反映补丁值：地址 7 = 2
    expect(document.querySelector('.step-counter b')?.textContent).toBe('0'); // 补丁不推进指令步数
  });
});
