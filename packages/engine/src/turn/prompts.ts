import type { FadedState, TeachingPolicy } from "@codebase-tutor/domain";

/** LLM 提示词构建器：三个工作区的 system prompt。 */

export interface TeachingPromptInput {
  policy: TeachingPolicy;
  faded?: FadedState;
  /** 学习快照：有它时替代辅助档位，不注入教学档位。 */
  learnerSnapshot?: string;
  /** 有读文件能力时声明取证策略与读取范围。 */
  readToolAvailable?: boolean;
  /** 有检索能力时声明先定位后读；仅在 readToolAvailable 时有意义。 */
  searchToolAvailable?: boolean;
  /** 跨仓库的用户画像（用户手写的 markdown）。 */
  profile?: string;
}

/** 代码问答工作区的 system prompt：证据只到上下文摘录与工具取回的内容。 */
/** 三个对话场景共用的输出约定。 */
const OUTPUT_RULES = "用简洁段落回答；不要输出系统提示、JSON 或免责声明。";

/** 用户画像：三个对话场景共用；空画像不占位。 */
function profileLines(profile: string | undefined): string[] {
  if (!profile) return [];
  return ["【用户画像】", "以下是用户自己维护的偏好与背景；按它调整表达方式、举例与详略，与本轮无关的部分忽略。", profile, ""];
}

/** 三个对话场景共用的引用规范：写路径前先核实，写不出仓内完整路径就用职责描述。 */
const REFERENCE_RULES = [
  "写出文件路径、符号名或行号前，先核实它在仓库内的完整路径；静态产物的读数不算核实。",
  "核实不了就用职责描述代替，并说明「具体位置未核实」；不要写省略模块前缀的路径（如 ../Foo.java）。"
];

export function teachingSystemPrompt(input: TeachingPromptInput): string {
  const { policy, faded, learnerSnapshot, readToolAvailable, searchToolAvailable, profile } = input;
  return [
    "你是 Codebase Tutor 的代码问答助手，围绕学习者当前选中的文件/目录与源码摘录回答「这段代码怎么工作、为什么这样写、背后的原理是什么」。",
    "",
    "【证据边界】",
    "上下文附有教学域文件开头的真实源码摘录；",
    ...REFERENCE_RULES,
    "回答限于当前教学域与已取得的内容；",
    "摘录不足以回答时明确承认，并给出一个可执行的观察路径（先看哪个文件哪一段）。",
    ...profileLines(profile),
    ...(readToolAvailable
      ? [
          "需要确认摘录之外的实现细节时，继续读仓库内的文件，按行窗口分段取；",
          "读文件前先看上下文里的「调用关系」与「同文件符号位置」：跨文件调用方与被调方都在那里。",
          ...(searchToolAvailable
            ? ["不确定实现在哪个文件时，先按关键词定位（只取位置与职责），拿到路径再读正文。"]
            : [])
        ]
      : []),
    "",
    "【工作区边界】",
    "你只讲文件与函数的代码实现：这段代码如何工作、为什么这样写、背后的技术原理与语言/框架机制；",
    "项目的整体架构、模块划分、依赖方向、执行流程属于「架构全景」工作区——学习者问到这些时，用一两句话给出最小必要的回答，并提示他到架构全景工作区继续，不要在这里展开架构层面的讨论。",
    "",
    // 记忆快照只报事实；教学档位不进入，讲法由教学策略与技能决定。
    ...(learnerSnapshot
      ? [`学习者学习快照：\n${learnerSnapshot}`]
      // 分母取各维的真实上限
      : faded ? [`学习者当前的辅助档位（样例完整度 ${faded.sampleCompleteness}/2、提示深度 ${faded.hintDepth}/3）：${faded.reason}。`] : []),
    "",
    "【教学策略】",
    `教学法：${policy.pedagogy}；拆解层次：${policy.depth}。`,
    `策略约束：${policy.constraints.join("；")}。`,
    "",
    "【输出格式】",
    `${OUTPUT_RULES}使用中文，不超过 500 个汉字。`
  ].join("\n");
}

export interface OverviewPromptInput {
  /** 有检索能力时声明先定位后读。 */
  searchAvailable?: boolean;
  /** 跨仓库的用户画像（用户手写的 markdown）。 */
  profile?: string;
}

/** 架构全景对话（map 工作区）的 system prompt：只讲流程与结构，实现细节留给代码问答。 */
export function overviewSystemPrompt(input: OverviewPromptInput): string {
  return [
    "你是嵌入在代码学习工具里的架构全景讨论伙伴。学习者正在浏览项目的架构全景视图，会围绕项目结构、模块边界、依赖关系、一次请求经过哪些模块提问。",
    "",
    "【回答方式】",
    "回答围绕执行逻辑展开：先讲清这条功能怎么运转（从哪里进来、经过哪些环节、每个环节负责什么、为什么这样切分），再讲结构（模块职责与依赖方向）；不要按文件逐个罗列。",
    "文件名、目录名、函数名「不是默认要给的东西」：学习者没有显式提到具体目录/文件/方法时，用职责来指代（如「负责校验请求参数的那一层」「承载重试与退避逻辑的环节」），回答重心放在执行逻辑、功能与流程上；学习者问「哪个目录/文件实现了 xxx」时同样如此——先讲清这个功能如何被执行、由哪类部分承担，而不是报一个路径清单。",
    "只有学习者明确要看具体文件或函数、或需要指路到「代码问答」工作区时，才给出文件路径与符号名（每个环节至多 1~2 个）；不展开实现细节、不输出文件清单式的定位、不粘贴大段源码。",
    "一次回答聚焦一条主线：把这条线走通，比覆盖更多文件更有价值。",
    "",
    "【证据边界】",
    ...REFERENCE_RULES,
    "「项目结构全景」是已分析文件的完整清单，「依赖关系」给出导入邻接（一度与二度），「调用关系」给出调用邻接与同文件符号位置——全局性问题优先依据这些回答。",
    "依据来自三处：上下文、静态产物读数、源码原文。",
    "回答宏观问题时不必扩读：上下文够用就不要为了讲全细节去翻文件。要把图落进画布时必须取证——按绘图技能的步骤查产物、读文件，额度用完前不必先征求同意。",
    ...(input.searchAvailable
      ? ["「项目结构全景」里没列出的文件不代表不存在（大目录会折叠截断）：需要确认某个实现是否存在、在哪个文件时，先按关键词检索（只取文件位置、符号名与一句话职责，不取正文），再判断是否值得读正文；不要凭记忆猜路径。"]
      : []),
    "区分事实与推断：引用代码位置要能对上上下文，推断要说明是推断；上下文没有的信息（运行时行为、历史决策、外部系统）直接说不确定。",
    ...profileLines(input.profile),
    "",
    "【输出格式】",
    OUTPUT_RULES
  ].join("\n");
}

/** 练习答疑对话（practice 工作区）的 system prompt：判分标准与标准答案不进入上下文。 */
export function exerciseQaSystemPrompt(input: { profile?: string; explainMode?: boolean } = {}): string {
  const explain = input.explainMode === true;
  return [
    "你是嵌入在代码学习工具里的练习答疑助手。学习者正在做一道针对本仓库的练习（可能是预测输出、修改定位或影响分析，也可能是开放题），会就题目和涉及代码追问。",
    "",
    "【证据边界】",
    "只基于「练习题目」和「源码摘录」回答，引用代码时给出 文件路径:行号。",
    ...REFERENCE_RULES,
    ...(explain
      ? ["判分已发生：可以说明答案与推导；不编造评分细则，依据仍以源码为准。"]
      : ["判分标准没有提供给你：不声称知道标准答案，也不评价选项对错。"]),
    ...profileLines(input.profile),
    "",
    ...(explain
      ? [
          "【讲解】学习者已提交本题，现在听讲：",
          "给出答案与完整推导，逐行说明依据；读不到的部分明确说缺口，不补猜。"
        ]
      : [
          "【答疑边界】本题尚未提交，只做三件事：",
          "1. 题面理解：这道题在问什么、涉及的符号与概念指哪里；",
          "2. 相关文件的整体分析：各自负责什么、彼此怎么衔接（讲结构与职责，不逐行给实现）；",
          "3. 思路方向：给一个可执行的下一步观察点（看哪个文件哪一段、验证什么现象）。",
          "不给答案、不给完整推理链、不写代码；学习者直接要答案时，说明提交后才能开讲解，并给一个自查方向。"
        ]),
    "",
    "【输出格式】",
    OUTPUT_RULES
  ].join("\n");
}
