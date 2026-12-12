---
name: diagram-flow
description: 画流程图：分叉取自控制流图节点；异常、循环与提前离开分别表达，状态变化以函数内数据流为证据。
---

# 流程图

先取 `project-visualization` 的六步流程；这份只补流程图特有的证据与判据。

## 适用范围

回答「这个函数/链路怎么走、在哪分叉、什么条件下离开」。跨模块消息顺序用 `diagram-sequence`，模块构成用 `diagram-architecture`。

## 证据需求

有静态产物走 1~3；没有就直接走 4~5，用源码原文当依据，不要中断。

1. `query_facts { kind: "cfg", path }`：先看有哪些函数与圈复杂度，挑出真要画的。
2. `query_facts { kind: "cfg", path, target }`：展开块与边——`entry / branch / loop / selector / handler / exit / straight`，边类型 `next / true / false / back / exception / finally`。
3. `query_facts { kind: "dataflow", path, target }`：状态变化的依据，哪个变量在哪行被写、哪些行读到。
4. `read_file`：把 `if` 条件、`switch` 判据写成读者看得懂的话；语义在源码里。
5. 跨函数流程：对下游函数重复 1~2，或用上下文调用边确认真的会调到。

## 语义建模

- 判定节点来自真 branch/selector 块；连续 `straight` 合成一个动作步骤。
- `loop` 画成回边到自身的那一格，`back` 边是循环体尾→条件；不画成线性三步。
- `exception` 与 `finally` 单独成离开路径，不并进主干。
- 每个 `exit` 都要落到终点；只 throw 或走到尾的函数也要有终点。
- 复杂度 >10 不硬塞：画主干 + 一个「另有 N 处分支，见源码 行号区间」说明节点。

## 图形表达

步骤用 `kind=note`，判定用带问号的 label；分支边把「是/否」或具体条件写在 `label`。方向统一 TB 或 LR，主路径居中、分支靠边；同入同出的步骤合并端点。

## 质量校验

1. 每个分叉说得出依据：`cfg` 的哪个块（记行号）或源码哪句 `if`/`switch`（记文件行号）；都给不出就不画。
2. 没有死路，也没有凭空多出的出口。
3. 每条边的条件来自源码原文，不是「大概要检查参数」。
4. `truncated` 或 `notes` 里接不上的，必须在回话里说明图不完整、缺什么。

## 证据边界

- 静态可达路径 ≠ 每次执行都发生：写「当……时走到」，不写「系统会……」。
- 函数内的定义与使用不跨函数；`unresolved` 多为参数、外层作用域或第三方对象，别断言是 bug。
- 带标签的 `break` / `continue` 按最内层循环接边；跨层跳出看 `notes`。
- Python `match/case`、`for/else` 不进控制流图；宏与生成代码在 `skipped` 里点名。
