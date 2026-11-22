# dsh-workspace-migrate

[![npm](https://img.shields.io/npm/v/dsh-workspace-migrate)](https://www.npmjs.com/package/dsh-workspace-migrate)
[![DSH Plugin Store](https://img.shields.io/badge/DSH%20Plugin%20Store-listed-4C8DFF)](https://www.dshplugin.store/plugin/lij0000-arch/dsh-workspace-migrate)
[![dshopen](https://img.shields.io/badge/dshopen.org-listed-2EA44F)](https://dshopen.org/plugins/dsh-workspace-migrate)
[![release](https://img.shields.io/github/v/release/lij0000-arch/dsh-workspace-migrate?label=release)](https://github.com/lij0000-arch/dsh-workspace-migrate/releases)
[![license](https://img.shields.io/github/license/lij0000-arch/dsh-workspace-migrate)](LICENSE)

把一台电脑上的 **工作区、对话记录、项目文件** 打包带走，在另一台电脑上还原，接着聊。

不是复制 `~/.dsh` 目录——会话通过 Harness 的官方服务重建，所以新机器上的侧栏、标题、归档状态、附件引用都是正常的，而不是一堆打不开的文件。

> 官方仓库：**https://github.com/lij0000-arch/dsh-workspace-migrate**。npm 包名 `dsh-workspace-migrate` 仅由本仓库发布；其它同名仓库是该项目的派生版本。

## 安装

一条命令，包只来自 npm：

```bash
dsh plugin --profile desktop add dsh-workspace-migrate
```

`--profile` 指定装进哪个 profile（桌面端是 `desktop`，`dsh web` 通常是 `web`；profile 名就是 `~/.dsh/profiles` 下的目录名）。多个 profile 各装一次即可。

> 0.9.1 及更早版本存在已知缺陷：导入分叉会话后无法读取。建议直接使用 **0.10.1** 或更高版本。

装完在 **设置 → 迁移到另一台电脑** 里使用。要求 DSH `>=0.2.1-rc.2 <0.3.0 || >=0.2.2-rc.1 <0.3.0 || >=0.2.3-alpha.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0`。

## 三步迁移

![导出（旧电脑）：勾选工作区，选目标系统](https://raw.githubusercontent.com/lij0000-arch/dsh-workspace-migrate/main/docs/images/export-page.png)

**① 旧电脑导出**：勾选要带走的工作区 → 选**目标系统**（另一台是 Mac 就选 macOS，路径分隔符和非法文件名会自动处理）→ 开始导出。

导出结果是一个目录，每个项目一个 `.dshmig` 文件（其实是个 ZIP），连同项目文件一起打包。

**② 拷过去**：U 盘、网盘、局域网都行。

![导入（新电脑）：选目录、勾包、体检](https://raw.githubusercontent.com/lij0000-arch/dsh-workspace-migrate/main/docs/images/import-check.png)

**③ 新电脑导入**：点【浏览…】选目录 → 勾选要导入的包（可多选）→ 填【导入到】→ 点【导入前体检】看结论 → 开始导入。

![导入完成：追加、分叉、重启提示](https://raw.githubusercontent.com/lij0000-arch/dsh-workspace-migrate/main/docs/images/import-done.png)

导入完成后**完全退出 DSH 再打开**（含托盘），侧栏和缓存才会完全刷新。

单包/单文件默认上限 4 GiB：超过上限的文件会自动跳过，并在包旁边生成 <包名>.large/ 目录和 large-files.json，列出哪些文件没进包、应放到哪个相对路径；把这些文件按路径放进 .large/ 目录即可，导入时会自动还原，不补也不影响其它文件。ZIP 读写已支持 ZIP64，单个迁移包可以包含超过 65,535 个条目。

## 几种常见情况

**旧电脑还在用，想同步最新进展。**
用【增量更新已有迁移包】刷新同一个包，再导入到新电脑。同名会话会自动走「更新（只追加）」，只把新事件接到尾部；项目文件也按文件增量复制，不会覆盖你新电脑上改过的文件（除非勾选「目标目录非空时仍覆盖」）。

**两边各聊了一段，内容分叉了。**
体检会标出「两边都有新增」，你可以选【作为分叉】：两边内容都保留，新分支以官方分叉会话的形式挂在原会话下。

**目标会话正在用。**
DSH 的会话日志同一时间只允许一个写入者。目标会话开着或正在跑时追加会被拒绝，插件会重试并提示「请关闭该会话后重新导入」。

**导错了。**
底部有【撤销这次导入】：把这次**新建**的项目和会话移到 `~/.dsh/trash/`，可以手工找回。追加过的会话内容不会回退，所以导入后只要在会话里继续聊过，撤销按钮就会变灰。

## 能力与边界

**会在本地做的事**

- 读 `~/.dsh` 里的工作区登记与会话日志，读出项目文件、附件
- 导入时通过 `sessionPersistence` / `workspaceRegistry` 重建，不直接改数据库文件
- 路径改写：把旧机器的绝对路径换成新路径，否则续聊时模型会去找不存在的文件
- 模型路由：导入的会话默认跟随本机默认模型，避免旧机的 provider 在新机上没有凭据（见「导入后的模型路由」）

**不会做的事**

- **不联网**：没有上传、没有遥测、没有远程接口，所有操作都在本机完成
- **不迁移凭据**：`~/.dsh/.credentials.yaml` 不进包，新机器需要重新登录（所以会话的模型路由也要跟着换，见下）
- **不执行安装**：插件清单只是文字，安装命令由你在对话里确认后执行
- **不删除会话**：DSH 没有删除 API；撤销只是移到 `~/.dsh/trash/`

**已知限制**

- 日志格式有方向性：旧版导出的包可以被新版导入，反过来不行；两台机器版本差得越多，越建议先统一版本
- 子代理会话不带（它们在 DSH 里本来就不显示）
- 跨系统的自动化测试覆盖了路径改写、分隔符转换、Windows 非法文件名清洗，但真机只有 Windows 验证过；迁到 Mac/Linux 建议先小批量试
- 体检的准确性依赖【导入到】目录：留空时路径比对只能用启发式，带空格的旧路径可能被判成「两边都有新增」
- 单包/单文件默认上限 4 GiB（超过上限的文件仍走 `<包名>.large/` 手动补齐；ZIP64 已支持超过 65,535 个条目）：更大的文件不会进包，导出会在包旁生成 <包名>.large/ 并列出应放的相对路径，按提示放进去即可，导入时自动还原

## 会话路径（本机功能）

设置页的 **「会话路径」** 标签页，用来在**本机**修改会话的工作目录，和跨电脑迁移完全独立：

![会话路径：按工作区分组，可单条或整体更换工作目录（示意图，演示数据）](https://raw.githubusercontent.com/lij0000-arch/dsh-workspace-migrate/main/docs/images/session-paths.png)

- 按工作区分组列出会话，分组可折叠；支持按标题或路径筛选
- 列表口径与侧栏一致：不显示子代理会话、已归档会话、空会话、已删除会话
- 两种改法：
  - **单条会话**：选中一条，填新目录（可浏览）
  - **整体更换**：点工作区分组的「整体更换」，把该目录下所有会话一起换到新路径，并重建工作区登记
- 整体更换时可勾选 **同时把项目文件复制到新路径**（递归复制，原目录保留）
- 可选 **同时改写对话里提到的旧路径**：历史消息、工具调用里的旧路径字符串一起替换
- 自动处理四件事：会话日志首行的 `cwd`、日志目录、投影缓存里的路径、工作区归属
- 安全约束：不能改当前正在使用的会话；目标目录必须存在且是目录；目标已有同名会话时拒绝覆盖
- 复制项目文件时，目标目录不能位于源目录内部，源目录也不能位于目标目录内部（否则会递归复制/覆盖原目录）；路径按真实路径（含 symlink/junction）检查
- 改动前自动备份到 `~/.dsh/trash/session-path-<时间>/`，可逐字节回滚
- **改完需要完全退出 DSH 再打开**，侧栏与投影才会刷新

如果重启后侧栏仍看不到会话，或启动时报「同一会话归属两个工作区」/只剩欢迎页，说明工作区登记表需要修复。完全退出 DSH 后按情况运行（都在 `~/.dsh/storages/`，插件启动后会自动放好）：

- 只缺补登记：双击 `dsh-migrate-fix-workspace.bat`（或运行 `dsh-migrate-fix-workspace.mjs`）
- 重复归属 / 登记表损坏：运行 `node ~/.dsh/storages/dsh-migrate-fix-workspace-registry.mjs`，可先加 `--dry` 预览；脚本会先备份到 `~/.dsh/trash/`

> 如果你在 **0.10.2 或更早版本**、用 `/` 开头的路径（Linux/macOS）改过工作目录：那几版写出的目录名会多一个前导 `-`，DSH 重启会把日志判成 `corrupt session log`。升级后完全退出 DSH，运行 `node ~/.dsh/storages/dsh-migrate-fix-session-dirnames.mjs`（插件启动后会自动放好；也可以直接跑包里的 `tools/fix-session-dirnames.mjs`）即可把已有目录移正，脚本会把改动清单写到 `~/.dsh/trash/`。

> 如果你在 **0.10.4 或更早版本**改路径后遇到「所有工作区消失 / 新建工作区不可用」：先完全退出 DSH，再运行 `node ~/.dsh/storages/dsh-migrate-fix-workspace-registry.mjs`（或包里的 `tools/fix-workspace-registry.mjs`）修复工作区登记表；脚本会先备份到 `~/.dsh/trash/`，支持 `--dry` 预览。

> 如果你在 **0.10.7 或更早版本**把单条会话改到另一个已登记的工作区后重启，DSH 启动报「同一会话归属两个工作区」或只剩欢迎页：这是重启协调在摘除旧归属时误用了按 cwd 过滤后的 `sessionIds`。升级到 0.10.8 后重启协调会无条件从其它工作区摘除，并在清 journal 前按 durable 登记表审计；已损坏的登记表仍可用上面的 `fix-workspace-registry.mjs` 修复。

## 兼容模式

某些会话导入后打不开，或打开后没法续聊。插件会在导入时**自动识别并处理**这类会话，不需要手动开关：

| 情况 | 原因 |
|---|---|
| 导入后提示「会话无法读取」 | 会话由旧版 DSH 写入，新版因压缩/请求记账校验不通过而拒绝加载 |
| 续聊报上下文超限 | 会话太长（几十万到几百万 token），整段历史装不进模型窗口 |

处理方式是：丢弃压缩与请求记账、把覆盖操作改成追加、按上下文预算只保留最近若干回合，并把回合序号重新从 1 编号。**会话头部（系统提示词等）始终保留**；万一头部缺失，会补一条受保护的 system/message，避免会话读回来之后聊一阵才报格式错误。消息与工具调用都保留，只是更早的历史不在应用里，原始迁移包仍完整保留。

结果卡片会写明本次做了哪些调整（例如「会话过长，已只保留最近 N 个回合」）。如果某条会话确实需要完整历史，可以在旧机器上把它拆成多个会话后再分别打包。

## 导入后的模型路由

迁移包不带凭据，但会话日志里记着**旧机器的模型路由**（例如 `deepseek-official`）。新机器上这条路由可能没有可用的 Key：会话能打开、历史能看，一发消息就报鉴权失败，或者被包成 `DeepSeek Messages transport failed`（长会话尤其容易，因为 401 发生在客户端还在上传请求体的时候）。

所以导入时插件会在会话日志尾部补一条 `model/selection` 事件，把模型选择落到**本机默认模型**上（取宿主 `agentDefaultModel` 的当前值）。新建、追加、分叉（以及分叉失败时的普通副本）导入都会在最后落到本机路由；已经指向本机同一路由的会话不会被改动。补的是日志事件，历史消息本身不改。

- **默认行为**：只要旧路由与本机默认不同就切，**即使旧 provider 在本机也配置了 Key**。这是有意为之：迁移只搬数据不搬凭据，无法可靠判断旧路由在本机是否可用，统一跟随本机默认最可预期。想保留原路由：插件配置里设 `modelRoute: keep`（此时完全不改）。
- **提示出现时机**：模型选择在导入后立即对模型选择器和下一条请求生效；历史里的「model changed」提示不是导入瞬间写入的，而是**下一次发送消息**时 DSH 比较上一条 `request/header` 后生成。
- 宿主没有 `agentDefaultModel` 服务，或它没有默认值时，插件不猜模型，保持日志原样。
- 修已经导入过的会话（老版本插件导入的）：完全退出 DSH 后运行

  ```bash
  # 先预览，不改文件
  node <插件目录>/tools/fix-session-model-route.mjs --all --dry-run
  # 桌面端 profile 的默认模型
  node <插件目录>/tools/fix-session-model-route.mjs --all --profile desktop --dry-run
  # 只修一条 / 修全部
  node <插件目录>/tools/fix-session-model-route.mjs --session <会话 id>
  node <插件目录>/tools/fix-session-model-route.mjs --all
  ```

  默认路由从 profile 的 `cordis.patch.yml` 里的 `agent-default-model` 读取：用 `--profile desktop`、`--profile web` 或其他 profile 名指定；不指定时会扫描 `~/.dsh/profiles/*` 和根目录的 `cordis.patch.yml`，多个 profile 的默认路由不一致时会提示明确指定，找不到时也会列出检查过的文件。也可以用 `--provider` / `--model` / `--effort` 直接指定。脚本会先备份会话日志、写后校验，改完重启 DSH 生效（会话日志同一时间只允许一个写入者，运行前请确保目标会话没有在跑）。

## 致谢

这个插件的不少改进来自使用者的反馈，感谢他们：

| 贡献 | 内容 |
|---|---|
| [@xinink](https://github.com/xinink) | 报告 Web 引导阶段插件加载失败（[#2](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/2)），定位到 `inject` 未声明的 `uiWorkspace` 读取，已在 0.8.3 修复 |
| [@ChexLant](https://github.com/ChexLant) | 报告展开 fork 会话后导入不可读（[#3](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/3)），定位到 unseeded 会话残留 `inherited` end-seed 标记，已在 0.10.0 修复 |
| [@xinink](https://github.com/xinink) | 报告「切换工作区位置」后会话目录名多一个前导 `-`，DSH 重启判成 `corrupt session log`（[#4](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/4)），0.10.3 按 DSH `projectKey()` 重写编码并附带离线修复工具 |
| [@ChexLant](https://github.com/ChexLant) | 报告长会话裁剪后导入报 `developer/message headerSeq must reference an earlier request/header`（[#5](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/5)），0.10.4 在写盘前清理悬空 `headerSeq`，消息本身保留 |
| [@Jair0824](https://github.com/Jair0824) | 报告切换工作区位置后所有工作区消失、新建工作区不可用（[#6](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/6)），0.10.5 把工作区登记延后到重启后统一 attach/detach，并附带注册表修复工具 |
| [@ChexLant](https://github.com/ChexLant) | 报告两台机器来回导入会不断产生打不开的「（分叉）」会话（[#7](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/7)），0.10.5 修正比较口径、稳定占位头并重映射分叉标题引用 |
| [@xinink](https://github.com/xinink) | 报告导入带旧 compaction 记录的超长会话时，裁剪丢掉系统提示词与标题，占位头又用了 DSH 拒绝的 source（[#9](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/9)），0.10.7 裁剪前保留真实提示词/标题，占位头改用合法 `system-prompt` source |
| [@xinink](https://github.com/xinink) | 报告旧版迁移包中的 `system-prompt-placeholder` 会被原样复制进新会话，DSH 0.3 判为不可读（[#10](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/10)），0.10.7 在所有导入读取路径统一归一化为合法 `system-prompt` source |
| [@xinink](https://github.com/xinink) | 报告超过 65,535 个条目时迁移包无法导入、导出失败（[#12](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/12)），0.10.7 增加 ZIP64 读写并改为流式解包 |
| [@QwQZZZZZ](https://github.com/QwQZZZZZ) | 提出模型路由适配并贡献 PR [#8](https://github.com/lij0000-arch/dsh-workspace-migrate/pull/8)（[#11](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/11)），0.10.7 导入的会话默认落到本机默认模型，并附带修复工具 |
| [@xinink](https://github.com/xinink) | 报告导入同 ID 且两边分叉的 seeded 会话时，`image/offload` 的 `targets[].seq` 未随 fork 插入事件而偏移（[#13](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/13)），0.10.8 增加事件级 seq 引用更新并补回归测试 |
| [@GoodgoodNewNew](https://github.com/GoodgoodNewNew) | 报告整体更换工作区时，目标目录位于源目录内部会失控递归复制（[#14](https://github.com/lij0000-arch/dsh-workspace-migrate/issues/14)），0.10.9 在任何修改前做真实路径包含检查，并在 `copyTree` 增加独立防护 |
| 一位用户 | 报告导出含有超大文件的项目时失败（ZIP 4 GiB 上限），0.10.2 增加超限文件清单、包外存放与导入自动还原 |

> 报告缺陷或提出建议被采纳后，会记在这里，同时写进对应版本的 Release 说明。

## 支持这个项目

这个插件是按用户反馈持续优化的：遇到问题、想要什么功能，直接发邮件到 **lij0000@sina.com**，不用客气。

如果迁移帮你省下了半天时间，也可以请我喝杯咖啡 ☕ —— [爱发电](https://afdian.com/a/J-Lee)。

赞助是纯自愿的：它不改变 MIT 许可，也不解锁任何私有功能。这个插件的全部能力都在这份代码里。

## 开发

- `index.js`：Host 半边。注册 `sessionPersistence` / `workspaceRegistry` / `webServer`，在 `/api/dsh-migrate` 下提供 `inventory` / `bundle-info` / `scan` / `preview` / `check` / `export` / `import` / `task` / `rollback` / `cleanup` / `setup-workspace` / `last-import`；「会话路径」是独立功能，走单独的 `/api/dsh-session-path`（`list` / `apply` / `workspace-apply` / `reconcile` / `make-fixer`）
- `client.js`：Client 半边。注册 `settings.section` 的 `migration` 页签，纯 React 无构建
- `tools/fix-workspace-sessions.mjs`：离线修复脚本（DSH 关闭后运行），把「日志头已指向工作区路径、但登记表里没挂上」的会话补登记；顺带修复首帧多行等旧日志格式问题
- `tools/fix-session-dirnames.mjs`：离线修复脚本（DSH 关闭后运行），按 `header.cwd` 重新计算会话目录名，修正 0.10.2 及更早版本在 `/` 路径上写出的多余前导 `-`
- `tools/fix-workspace-registry.mjs`：离线修复脚本（DSH 关闭后运行），修正工作区登记表的重复归属、归档冲突、缺前缀与顺序/表不一致，先备份再原子写回；支持 `--dry` 预览和 `--help` 说明
- `tools/fix-session-model-route.mjs`：离线修复脚本（DSH 关闭后运行），给旧版本导入的会话追加本机默认模型的 `model/selection`，支持 `--dry-run`、备份、校验和 `--profile`
- `test/`：随仓库的测试脚本，供用户和开发者运行；设置 `DSH_REPO=<DeepSeek Harness 仓库>` 时部分测试会额外用真实会话后端验证读取。测试不随 npm 包发布。只提交测试脚本本身：`coverage/`、`*.log`、`node_modules/`、`__pycache__/` 等测试产物和缓存不入库；含真实凭据或用户数据的 fixtures 必须先脱敏或替换为假数据

仓库包含运行需要的文件和 `test/` 下的测试脚本；完整的发布前自检由维护者运行。
## License

MIT
