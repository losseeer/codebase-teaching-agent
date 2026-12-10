# 工具检索评测（零 token 确定性判分）
生成时间：2026-12-10T13:43:03.201Z

四臂：**现状** = `tool_search` 的 BM25（名字×3、分组×2、标签×2、摘要×1）；**对照** = 改动前的整串小写子串匹配；**加中文词** = 同一套 BM25，只在语料里给每条工具并上一串中文说法；**译成英文** = 同一套 BM25，只把查询侧换成人工英译，语料不动。两臂都看过查询与目录，属乐观上界，只用于臂与臂比较。

读法：现状与对照的差是这次改动的收益；加中文词与译成英文的差，是「语料侧放关键词」与「查询侧做翻译」两种放法的差——后者解决语言，但不解决用词不一致与词形变化。
未覆盖：本数据集没有带代码标识符的查询（如「sl-jump 的 RouteEvictSubscription 怎么注册」）。真实场景里标识符是 idf 最高的 token，而翻译可能把它意译掉，这一项没有测。

## github-tools.json（server=github，工具 30 条，正例 24 条，负例 2 条）

| 臂 | hit@5 | 首位命中率 MRR | 零命中例数 |
|---|---|---|---|
| 现状（BM25） | 25.0%（6/24） | 0.167 | 18 |
| 对照（整串匹配） | 0.0%（0/24） | 0.000 | 24 |
| 现状 + 中文关键词 | 95.8%（23/24） | 0.861 | 1 |
| 查询译成英文（语料不动） | 75.0%（18/24） | 0.608 | 6 |

| 用例 | 查询 | 期望 | 现状前 3 | 对照前 3 | 加中文词前 3 | 译成英文前 3 |
|---|---|---|---|---|---|---|
| t-pr-what | 这个 PR 改了什么 | pull_request_read | ❌ （零命中） | ❌ （零命中） | ✅ pull_request_read、search_pull_requests、list_pull_requests | ❌ （零命中） |
| t-pr-diff | 看看 PR 的 diff 和改了哪些文件 | pull_request_read | ✅ get_commit、pull_request_read | ❌ （零命中） | ✅ pull_request_read、search_pull_requests、get_commit | ✅ get_commit、pull_request_read、get_me |
| t-pr-en | show me the diff of this pull request | pull_request_read | ✅ pull_request_read、get_me、get_job_logs | ❌ （零命中） | ✅ pull_request_read、get_me、get_job_logs | ✅ pull_request_read、get_me、get_job_logs |
| t-commit-who | 最近一次提交是谁做的 | get_commit | ❌ （零命中） | ❌ （零命中） | ✅ get_commit、search_commits、get_me | ✅ get_latest_release、get_commit、get_tag |
| t-commit-list | 列一下这个分支上的 commit 历史 | list_commits | ❌ get_commit、search_commits、get_tag | ❌ （零命中） | ✅ list_commits、get_commit、list_branches | ✅ list_commits、list_pull_requests、get_commit |
| t-commit-search | 搜一下提交信息里提到 retry 的 | search_commits | ❌ （零命中） | ❌ （零命中） | ✅ search_commits、list_commits、get_commit | ✅ search_commits、get_commit、get_tag |
| t-commit-touch | find recent commits touching the retry logic | search_commits | ✅ list_commits、search_commits、list_notifications | ❌ （零命中） | ✅ list_commits、search_commits、list_notifications | ✅ list_commits、search_commits、list_notifications |
| t-code-search | 仓库里有没有指数退避的实现 | search_code | ❌ （零命中） | ❌ （零命中） | ✅ search_issues、search_repositories、search_code | ❌ list_issue_types、issue_read、list_branches |
| t-branches | 有哪些分支 | list_branches | ❌ （零命中） | ❌ （零命中） | ✅ list_branches、list_commits、pull_request_read | ✅ list_branches |
| t-latest-release | 最新版本发布了吗 | get_latest_release | ❌ （零命中） | ❌ （零命中） | ✅ get_latest_release、list_releases、get_release_by_tag | ✅ get_latest_release、get_release_by_tag、list_notifications |
| t-tags | 所有 tag 列出来 | list_tags | ❌ get_tag、get_release_by_tag | ❌ （零命中） | ✅ get_tag、get_release_by_tag、list_tags | ✅ list_tags、list_branches、list_releases |
| t-issue-comment | 这个 issue 下面有人回复吗 | issue_read | ✅ list_issue_types、issue_read | ❌ （零命中） | ✅ issue_read、list_issue_types、list_issues | ✅ list_issue_types、issue_read、get_discussion |
| t-issue-search | 有没有人报过同样的空指针 | search_issues | ❌ （零命中） | ❌ （零命中） | ✅ search_issues、get_latest_release、issue_read | ❌ list_notifications、get_latest_release、get_me |
| t-me | 我的账号是哪个 | get_me | ❌ （零命中） | ❌ （零命中） | ✅ get_me、search_users | ❌ （零命中） |
| t-file | 读一下这个目录下的文件 | get_file_contents | ❌ （零命中） | ❌ （零命中） | ✅ get_file_contents、pull_request_read | ✅ get_file_contents、pull_request_read、get_commit |
| t-collab | 这个库有几个人能推代码 | list_repository_collaborators | ❌ （零命中） | ❌ （零命中） | ✅ list_repository_collaborators、search_code、list_code_scanning_alerts | ✅ search_code、list_code_scanning_alerts、list_repository_collaborators |
| t-label-issues | 标了 bug 标签的 issue | list_issues | ❌ list_issue_types、issue_read | ❌ （零命中） | ✅ list_issues、list_issue_types、issue_read | ✅ list_issues、search_issues、issue_read |
| t-reviewer | 谁 review 了这个 PR | pull_request_read | ❌ （零命中） | ❌ （零命中） | ❌ search_pull_requests、list_pull_requests | ❌ （零命中） |
| t-pr-search | 搜一下标题带 fix 的 PR | search_pull_requests | ❌ （零命中） | ❌ （零命中） | ✅ search_pull_requests、list_pull_requests | ❌ search_code、get_tag、get_commit |
| t-release-tag | release v1.2.0 的说明 | get_release_by_tag | ✅ get_latest_release、get_release_by_tag | ❌ （零命中） | ✅ get_release_by_tag、get_latest_release、get_label | ✅ get_release_by_tag、get_latest_release、list_notifications |
| t-blame | 这行代码最后一次改动是哪个 commit | get_file_blame | ❌ get_commit、search_commits、get_tag | ❌ （零命中） | ✅ get_file_blame、get_commit、search_commits | ✅ get_commit、search_commits、get_tag |
| t-ci-log | CI 为什么挂了，看日志 | get_job_logs | ❌ （零命中） | ❌ （零命中） | ✅ get_job_logs、actions_list、pull_request_read | ✅ get_job_logs、list_notifications、get_latest_release |
| t-workflow | 有哪些 workflow run | actions_list | ✅ actions_list、get_job_logs | ❌ （零命中） | ✅ list_branches、actions_list、get_job_logs | ✅ actions_list、get_job_logs、list_branches |
| t-notify | 最近的通知 | list_notifications | ❌ （零命中） | ❌ （零命中） | ✅ list_notifications | ✅ list_notifications |

负例（期望零命中；`—` 表示如实说没有，列出名字表示硬凑）：

- `t-neg-mail`「帮我发一封邮件给作者」→ 现状 （零命中）｜对照 （零命中）｜加中文词 list_repository_collaborators｜译成英文 list_repository_collaborators、list_commits、list_issue_types
- `t-neg-close`「把这个 issue 关掉」→ 现状 list_issue_types、issue_read｜对照 （零命中）｜加中文词 list_issue_types、issue_read、list_issues｜译成英文 list_issue_types、issue_read

