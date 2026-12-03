/**
 * 自带的虚构教学程序（全部为合法汇编；错误示例单独给出）。
 * 这些程序只在本虚拟机中运行，不涉及任何本机机器码。
 */

export interface Preset {
  id: string;
  name: string;
  tag: string;
  description: string;
  source: string;
}

/** 题目指定的回绕检查用例（保持五行原样，测试直接引用）。 */
export const WRAP_CHECK_SOURCE = [
  'MOV R0, 65535',
  'MOV R1, 1',
  'ADD R0, R1',
  'STORE 7, R0',
  'HALT',
  '',
].join('\n');

export const WRAP_PRESET: Preset = {
  id: 'wrap-check',
  name: '回绕检查（65535+1）',
  tag: '题目用例',
  description: 'MOV R0,65535 / MOV R1,1 / ADD R0,R1 / STORE 7,R0 / HALT：验证 ADD 模 65536 回绕后 R0=0、内存地址 7=0，HALT 时 PC 停在第 5 条。',
  source: [
    '; 题目指定用例：验证 16 位加法回绕',
    '; 65535 + 1 在模 65536 下等于 0',
    'MOV R0, 65535',
    'MOV R1, 1',
    'ADD R0, R1',
    'STORE 7, R0',
    'HALT',
    '',
  ].join('\n'),
};

export const HOT_LOOP_PRESET: Preset = {
  id: 'hot-loop',
  name: '热循环基准（计数+累加+写内存）',
  tag: '性能对比',
  description:
    'R0 作为递减计数器（用 R3=65535 充当 -1），循环体内累加 R1、写内存 16、回减并 JNZ。默认 3000 轮、动态执行约 12005 条指令，用于比较逐条解码与基本块编译；在循环指令上设断点可观察每轮再次命中。',
  source: [
    '; 热循环：3000 轮计数循环',
    '; R0=计数器  R1=累加和  R2=常数1  R3=65535(即 -1 的 16 位表示)',
    'MOV R0, 3000',
    'MOV R1, 0',
    'MOV R2, 1',
    'MOV R3, 65535',
    'loop:',
    'ADD R1, R2',
    'STORE 16, R1',
    'ADD R0, R3',
    'JNZ R0, loop',
    'HALT',
    '',
  ].join('\n'),
};

export const SUM_LOAD_PRESET: Preset = {
  id: 'sum-load',
  name: '求和循环 + LOAD 读回',
  tag: '全指令覆盖',
  description:
    '把递减中的计数器 R0（10,9,…,1）直接累加进 R1，得到 55，并逐轮写入地址 32；循环结束后用 LOAD 从地址 32 读回（55）覆盖 R3，再 STORE 到地址 33，演示 LOAD/STORE 与全部六条指令。',
  source: [
    '; 计算 10+9+...+1 = 55：把递减计数器本身累加',
    '; R0=计数器兼加数  R1=累加和  R3=65535(即 -1 的 16 位表示)',
    'MOV R0, 10',
    'MOV R1, 0',
    'MOV R3, 65535',
    'loop:',
    'ADD R1, R0',
    'STORE 32, R1',
    'ADD R0, R3',
    'JNZ R0, loop',
    'LOAD R3, 32',
    'STORE 33, R3',
    'HALT',
    '',
  ].join('\n'),
};

export const FALL_OFF_PRESET: Preset = {
  id: 'fall-off',
  name: '缺少 HALT（取指越界演示）',
  tag: '错误暂停',
  description: '程序没有 HALT：三条指令顺序执行完后 PC=3 越出长度为 3 的指令数组，下一次取指进入“取指错误”暂停，且不改变机器态。',
  source: [
    '; 故意不写 HALT：观察取指越界暂停',
    'MOV R0, 1',
    'MOV R1, 2',
    'ADD R0, R1',
    '',
  ].join('\n'),
};

/**
 * 反向调试题目用例：内存[7] 依次被写 1（0→1，值改变）、再写 1（1→1，
 * 同值写入但仍是一次实际 STORE）、再写 2（1→2，值改变）。
 * 用于区分“上一次实际写入”（命中最后一次 STORE，含同值写）与“上一次值改变”
 * （跳过同值写）；配合回退到第 3 步可清楚看到两条查询指向不同步骤。
 */
export const REVERSE_MEM7_SOURCE = [
  '; 反向调试用例：追踪内存[7] 的写入与值改变',
  '; 步骤2: STORE 7,R0 把 0 写成 1（写入且改变）',
  '; 步骤3: STORE 7,R0 再写 1（同值写入：算写入，但不算值改变）',
  '; 步骤5: STORE 7,R0 把 1 写成 2（写入且改变）',
  'MOV R0, 1',
  'STORE 7, R0',
  'STORE 7, R0',
  'MOV R0, 2',
  'STORE 7, R0',
  'HALT',
  '',
].join('\n');

export const REVERSE_MEM7_PRESET: Preset = {
  id: 'reverse-mem7',
  name: '反向调试用例 · 内存7 写入/改变',
  tag: '反向调试',
  description:
    '内存[7] 经历 0→1、再写 1（同值）、再写 2。在“反向调试”页用“按地址找上一次写入”与“地址值改变观察”可区分同值 STORE；回退到第 3 步后两条查询分别命中第 3 步（写入）与第 2 步（改变）。',
  source: REVERSE_MEM7_SOURCE,
};

/**
 * 反向调试量化用例：3 条初始化 + 循环体 3 条 ×332 轮 + HALT = 恰好 1000 个成功步骤，
 * 全程只写内存地址 7（每轮写当前计数器）。差分模式（间隔 64）下跳到第 537 步时，
 * 最近检查点为 #512，需从检查点重放 25 条指令；用于核对历史保存量与重放指令数。
 */
export const REVERSE_THOUSAND_SOURCE = [
  '; 反向调试量化用例：恰好 1000 步，只写地址 7',
  '; R0=计数器(332..1)  R3=65535(即 -1)  R1 未参与写内存',
  'MOV R0, 332',
  'MOV R3, 65535',
  'MOV R1, 0',
  'loop:',
  'STORE 7, R0',
  'ADD R0, R3',
  'JNZ R0, loop',
  'HALT',
  '',
].join('\n');

export const REVERSE_THOUSAND_PRESET: Preset = {
  id: 'reverse-thousand',
  name: '反向调试量化用例 · 千步单地址（跳537）',
  tag: '反向调试',
  description:
    '恰好 1000 个成功步骤且只写地址 7。建议把速度调到“极速”后连续运行到 HALT，在反向调试页用差分+64 间隔跳到步骤 537：最近检查点 #512、重放 25 条；页面统计与自动化测试记录历史保存量（差分约 249KB / 全快照约 851KB 序列化）。',
  source: REVERSE_THOUSAND_SOURCE,
};

export const ERROR_DEMO_PRESET: Preset = {
  id: 'error-demo',
  name: '错误示例（装载前拒绝）',
  tag: '语法校验',
  description: '集中展示立即数越界、非法寄存器、非法地址、未定义标签、重复标签等问题；点击“装载”后会在对应源码行给出错误，且不会影响当前已装载程序。',
  source: [
    '; 错误示例：装载时会被逐行定位并拒绝',
    'MOV R0, 70000',
    'MOV R9, 1',
    'STORE 256, R0',
    'JNZ R0, nowhere',
    'loop:',
    'MOV R0, 1',
    'JNZ R0, loop',
    'loop:',
    'HALT',
    '',
  ].join('\n'),
};

export const PRESETS: Preset[] = [
  WRAP_PRESET,
  REVERSE_MEM7_PRESET,
  REVERSE_THOUSAND_PRESET,
  HOT_LOOP_PRESET,
  SUM_LOAD_PRESET,
  FALL_OFF_PRESET,
  ERROR_DEMO_PRESET,
];

/** 应用启动时默认装载的程序（用户打开即可单步）。 */
export const DEFAULT_PRESET = WRAP_PRESET;
