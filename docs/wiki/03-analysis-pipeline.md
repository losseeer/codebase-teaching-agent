# 03 · 分析流水线（@codebase-tutor/analysis）

`packages/analysis` 只做**纯静态分析**：输入是仓库路径与文件清单，输出是索引、依赖图、符号表、入口清单、四类静态事实与摘要切片。它不碰数据库、不调用模型，引擎只从 `packages/analysis/src/index.ts` 这一个出口取用。

## 1. 流水线总览

```
仓库
 │
 ├─ ingestion    .tutorignore 过滤 + 语言扩展名白名单
 │
 ├─ extraction   tree-sitter 语法树 → 符号（函数/类/方法/接口/类型别名）
 │               失败回落正则（parseBackend = "regex"，记 degrade）
 │
 ├─ resolution   import 边（按语言分派）→ 仓内落点 + 外部包名
 │                调用边（call edges）
 │                类型派发边（Java/C# extends/implements）
 │                可选 LSP enrich（hover 类型 + 引用计数）
 │
 ├─ graph        合并成 DependencyGraph：
 │                imports / externals / calls / dispatch / symbols / entrypoints
 │
 ├─ entrypoints  框架入口与文件名约定入口
 │
 ├─ facts        逐文件四类确定性产物：cfg / dataflow / typeRelations / registry
 │
 └─ summarization 每个文件的结构切片（L1），供摘要缓存与上下文使用
```

## 2. 摄入（ingestion）

### 2.1 忽略规则

`createTutorIgnoreMatcher(repositoryPath)` 读取仓库根的 `.tutorignore`，语义接近 `.gitignore`：

- 支持注释、`*`、`?`、`**`、目录后缀、`!` 反向包含；
- 含 `/` 的模式在**任意深度**匹配（区别于 gitignore 锚定到文件所在目录）；
- 提供 `ignores(path, isDirectory)`、`shouldTraverse(dir)` 与 `signature`（供监听层区分用户改动与引擎播种）。

首次导入时若不存在 `.tutorignore`，`ensureTutorIgnore()` 会播种一份默认清单：忽略 `.git/`、`.tutor/`、各类 Agent 工作目录（`.claude/`、`.codex/` 等）、依赖与构建目录（`node_modules/`、`dist/`、`target/`、`.venv/` 等）。

### 2.2 语言与扩展名

`graphExtensions` 由 `domain/LANGUAGE_CAPABILITIES` 汇总而来，是"能进依赖图"的扩展名集合。引擎索引层在其上再补一批**只入索引、不进图**的扩展名：

```
.rb .php .svelte .json .mod .md .yml .yaml
```

保留这些文件是为了让界面能浏览、让摘要与出题能引用，但依赖图不为它们建边。

## 3. 抽取（extraction）

### 3.1 语法树后端

`packages/analysis/src/extraction/parser.ts` 是**唯一的语法树出口**（CFG 与切片共用）：

| 语法 | wasm 文件 |
|---|---|
| Python | `tree-sitter-python.wasm` |
| Java | `tree-sitter-java.wasm` |
| TypeScript | `tree-sitter-typescript.wasm` |
| TSX / JSX | `tree-sitter-tsx.wasm` |
| JavaScript | `tree-sitter-javascript.wasm` |
| Go | `tree-sitter-go.wasm` |
| Rust | `tree-sitter-rust.wasm` |
| C# | `tree-sitter-c-sharp.wasm` |
| C / C++ | `tree-sitter-cpp.wasm` |

关键导出：

- `withSyntaxTrees(path, content, visit)`：解析后把根节点交给回调，**遍历完立即 `tree.delete()`**（WASM 堆 GC 收不到）。
- `loadSymbolParser()`：初始化 WASM 语法加载器，返回 `{ backend: "ast" | "regex", reason? }`。
- `parseBackendStatus()`：全局解析后端状态；任何文件级回落都会在图数据里写明原因。

### 3.2 符号抽取

`extractSymbols(path, content)` 优先 AST（`extractSymbolsFromAst`），不可用时按语言回落正则。`SymbolInfo` 的关键字段：

- `name`、`kind`（函数/方法/类/接口/类型别名等）、`path`、`line`、`endLine`；
- `language`、`exported`、`container` 等结构信息；
- `endLine` 是锚点高亮、调用归属与讲解切片的共同依据。

`rankSymbolsByCalls` 按被调用次数排序，用于在出题与摘要时优先选"重要符号"。

### 3.3 文件角色

`classifyFileRoles(structure)` 按结构规则（确定、可复现、不依赖模型）给每个文件打一个粗分类：

| 角色 | 含义 |
|---|---|
| `core` | 执行主干（被入口依赖、调用密度高） |
| `support` | 支撑逻辑 |
| `infra` | 外部设施接入（配置、存储、日志、网络客户端） |
| `tool` | 末端工具（无依赖也不被依赖） |
| `test` | 测试路径（`isTestPath`） |

角色只在"文件"粒度取值，用于摘要与架构图的分层。

## 4. 解析（resolution）

### 4.1 import 边

`resolveFileImports(path, content, index)` 按语言分派：

| 语言 | 模块 | 解析依据 |
|---|---|---|
| TS/JS/TSX | `script-imports.ts` + `repo-manifest.ts` | 相对路径、`tsconfig.json` 的**通配**别名（如 `@/*`）、workspace 包名；落点逐个验证"同名文件是否真在仓库里" |
| Python | `python-imports.ts` | 绝对/相对导入，按候选路径映射到文件 |
| Java | `java-types.ts` | 全仓类型索引 + package 路径；支持通配导入 |
| Go | `go-imports.ts` | `go.mod` module 名 + 目录内 `.go` 文件 |
| Rust | `rust-imports.ts` | `mod`/`use` 路径 |
| C# | `csharp-imports.ts` | namespace 索引 |
| C/C++ | `cpp-imports.ts` | `#include` 相对路径 |

解析结果分两类：

- `paths`：仓内落点（真正画成边）；
- `externals`：解析不到的裸包名，只记名，不画边，也不参与影响面计算。

### 4.2 调用边与类型派发

- `extractCalls(contents, symbols, imports, javaTypes)`：跨文件函数调用、同文件调用、Java 接收者类型派发、去重。
- `extractJavaDispatch(path, content, javaTypes)`：Java `extends` / `implements` 的落点边。
- `collectJavaTypes` / `collectCSharpNamespaces`：先建全仓索引，再解析依赖（因此引擎要先把内容读全）。

### 4.3 外部依赖

`external-catalog.ts` 与 `external-names.ts` 负责把不同语言的裸包名归一成"包身份"，并按 package root 判断覆盖关系（例如 Go module 覆盖其子包）。外部依赖只用于架构图的"外部节点"与讲解，不影响仓内图。

### 4.4 可选 LSP 增强

`enrichWithLsp(repositoryPath, graph)` 在探测到可用语言服务时：

- TypeScript：`typescript-language-server --stdio`
- Python：`pylsp`

对每门语言最多处理 80 个符号，发送 `hover` 与 `references` 请求，回填 `symbol.type`（最多 300 字符）与 `symbol.referenceCount`。任一步失败只把该语言标为 `fallback`，不中断整体分析。

`DependencyGraph.semanticBackend` 因此有两种取值：`"lsp"` 或 `"static"`。

## 5. 依赖图

`buildDependencyGraph(repositoryPath, files)` 一次产出：

```ts
interface DependencyGraph {
  imports: Map<string, string[]>;        // 仓内 import 边
  externals: Map<string, string[]>;      // 仓外裸包名（不是边）
  calls: CallEdge[];                     // 调用边
  dispatch: TypeDispatchEdge[];          // 类型派发边（Java/C#）
  symbols: SymbolInfo[];                 // 全仓符号表
  entrypoints: SourceAnchor[];           // 入口锚点
  semanticBackend: "lsp" | "static";
  lspStatus: LspStatus[];                // 每门语言的可用性
  parseBackend: "ast" | "regex";
  parseBackendReason?: string;
}
```

配套工具：

- `serializeGraph` / `graphFromData`：在 DB / HTTP 间往返；
- `callNeighborhood(analysis, path)`：以某文件为中心取调用邻域（架构图节点抽屉与问答上下文用）；
- `impactRadius(graph, changedPaths)`：变更文件的反向影响面，出题与"改这里会影响谁"用。

## 6. 入口点

`detectEntrypoints(repositoryPath, files, contents)` 汇总三类证据：

| 语言 | 模块 | 识别对象 |
|---|---|---|
| Node/TS | `node-entrypoints.ts` | Fastify / Express / Koa / Nest 的实例构造、路由登记、`listen`；`package.json` 的 `main`/`bin`/`scripts`；`main`、`index`、`app`、`server`、`cli` 等文件名约定 |
| Java | `java-entrypoints.ts` | `main` 方法等 |
| Python | `python-entrypoints.ts` | `__main__`、脚本入口等 |
| 通用 | `url-routes.ts` | `extractRouteEndpoints` 抽取路由提供方与调用方（`normalizeRoute` 归一化路径） |

注意：客户端调用（如 `axios.get("/x")`）刻意不算服务入口，它是"打路由的一方"。

## 7. 四类静态事实（facts）

静态事实是**不进任何缓存键**的确定性产物：加一类分析不会让已导入的仓库重付模型调用。版本常量 `FACTS_VERSION = "facts-v2"`。

| 类别 | 模块 | 粒度 | 要点 |
|---|---|---|---|
| `cfg` | `facts/cfg.ts` | 函数级控制流图 | 语句级节点/边；覆盖 if/三元/循环（含 do-while 先跑后判）/switch（含贯穿）/try-catch-finally/return/throw/break/continue；单函数最多 200 块，超出置 `truncated`；圈复杂度 = 边数 − 节点数 + 2 |
| `dataflow` | `facts/dataflow.ts` | 函数内 | 定义与读到按**名字**记；成员与解构不拆开；不做别名/指针分析；不跨函数；分支汇合取并集（"可能到达"）；仓内查不到的定义进 `unresolved` |
| `typeRelations` | `facts/types.ts` | 文件级 | 继承/实现/字段/参数/返回值/泛型实参/类型别名；落点按名字全仓反查，同名标 `ambiguous`，查不到时边保留、`toFile` 为空 |
| `registry` | `facts/registration.ts` | 文件级 | 识别 `app.use(...)`、`router.get("/x")`、Nest 装饰器等**登记写法**；配置文件只收键名，不收值（`.tutor/` 是明文，避免泄露口令面） |

引擎侧的总装（`packages/engine/src/facts/build.ts`）：

- `analyzeFile(path, content, symbols, language, allSymbols)`：一次解析同时产出四类事实；
- `collectFileFacts(repositoryPath, files, symbols)`：批量遍历，跳过无语法文件的 CFG/数据流/类型关系，但注册索引仍覆盖 eligible 文件；
- `saveFileFacts`：写入 `static_fact` 表（一文件一行）。

查询侧（`packages/engine/src/facts/query.ts`）提供 `query_facts` 工具：按 `kind/path/target` 读取，并可给出仓库覆盖率与查询说明。

## 8. 摘要切片（summarization）

`buildFileSlices(structure, roles)` 把每个文件压成结构切片（L1），供摘要缓存与上下文注入：

- 最多 `MAX_SLICE_ENTRIES = 8` 个符号条目；
- 头部注释最多 `MAX_HEADER_COMMENT_CHARS = 120` 字符（`extractHeaderComment`）；
- 切片包含路径、角色、符号名与起止行、导入/被导入摘要等结构信息。

引擎的摘要缓存键为：

```
hash(contractVersion : modelVersion : JSON.stringify(slice))
```

因此"改摘要口径"或"换模型"才会失效，单纯新增一类静态事实不会触发重新摘要。

## 9. 语言能力矩阵

`domain/language-capabilities.ts` 用 9 个能力格自报每门语言的分析精度：

```
symbolExtraction  dependencyEdge  entrypoint  packageResolution  buildVisibility
controlFlow       dataflow        typeRelations  registry
```

每格取值：

| 取值 | 含义 |
|---|---|
| `exact` | 按权威规则落点，命中即可信（不足只表现为少画一条） |
| `approximate` | 启发式或粒度偏粗（可能多连或落到同名文件） |
| `unsupported` | 无专门规则，只剩文件名级通用回退或不进图 |

已登记语言：TypeScript/JavaScript、Vue、Python、Java、Go、Rust、C#、C/C++。未知语言一律回落 `unsupported`。

这张表是纯元数据：不参与建图、不进任何缓存键。界面上的精度提示直接读它。

## 10. 测试

`packages/analysis/src` 下的测试按模块分布（边解析、入口、图、事实、忽略规则等），另有 `packages/engine/src/indexer/integration` 用真实仓库样本验证端到端索引行为。新增语言时的最低要求：

1. 在 `LANGUAGE_CAPABILITIES` 登记 9 格与扩展名；
2. 补语法文件映射与 `resolveFileImports` 分派；
3. 补入口识别（如有）；
4. 补对应 `*.test.ts`。
