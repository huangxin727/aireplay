# 光谱云诊 AI 智能客服（`crm-aireqlay`）

面向网易七鱼在线客服工作台的 **AI 智能客服与运营控制台一体化系统**。在无需开通七鱼「智能机器人」模块的前提下，通过受控浏览器 RPA（或 OpenAPI Webhook）接入七鱼工作台，融合 **本地知识库检索、18 类诊所业务流程理解、槽位驱动智能追问、跨轮视觉看图诊断、异构双模型质检、SQLite 转接留档、内置鉴权 noVNC 远程验证与企微/钉钉/飞书告警闭环**。

> **详细文档导航**
> - **[客服业务规则与待确认事项](docs/光谱云诊客服业务规则.md)**（业务方已确认的处理原则、适用条件和回归测试）
> - **[产品设计文档与使用说明](docs/产品设计与使用说明.md)**（架构、核心机制、控制台使用指引与排查 FAQ）
> - **[云端部署与 GitHub Actions CI/CD 指南](DEPLOY_CLOUD.md)**（2C2G ECS Docker 部署、自动部署与数据保护）
> - **[会话质量日报推送与更新规范](docs/光谱云诊会话质量日报推送与更新规范.md)**（企微送达核对、入口更新、隔离试跑、补发与回滚）
> - **[控制台 UI 设计说明](光语云客_AI客服控制台_UI设计说明.md)**

---

## 一、核心能力一览

- **双模式接入**：
  - **Playwright 工作台 RPA（推荐，`npm run rpa`）**：自动监听七鱼多会话进线、防抖合并连发图文、草稿演练/全自动回复、自动转接人工客服组、真人介入自动停手。
  - **OpenAPI + Webhook 服务端模式（`npm run dev`）**：适用于高并发服务端对接场景。
- **光谱云诊业务理解与智能追问**：
  - 内置 7 大域 18 类业务流程规格（前置条件、操作步骤、异常分支），结合多问题拆解、改口纠偏与槽位记忆，绝不重复询问已确认信息或反复索图。
  - 支持跨轮报错截图识别（`qwen3.7-plus` / `qwen4-max`），并按场景自动附带已审核的操作截图与视频指引。
  - 对客全程采用自然真人同事口吻，严格知识库护栏（医疗诊断/用药剂量等高危红线必转交同事）。
- **运营控制台与质量闭环（`/console` & `/quality`）**：
  - **内置鉴权 noVNC 安全隧道**：遇到网易易盾「点击完成验证」或扫码时，直接在控制台弹窗一键启动远程画布亲自完成验证，无需 SSH、不暴露 6080 公网端口，验证完一键关闭回收内存。
  - **SQLite 会话与转接持久化（`./data/console-records.db`）**：发版与容器重启后自动恢复全部「已转接」与「待人工」记录，支持 **「一键沉淀转接知识」**（自动脱敏并带入视觉报错）及 `✓ 已沉淀入库` 标记。
  - **三层真实解决率与持续学习**：隔离统计显式确认解决率、20 分钟静默疑似解决、未解决升级与 24h 重开回滚；自动捕获同坐席人工接管经验待审核入库。
  - **6 项健康探针 + 结构化告警与故障恢复闭环**：实时监控浏览器、七鱼登录、坐席在线、大模型、巡检心跳与知识库，异常自动推送企微/钉钉/飞书并附带排查指引，发版重启不误报，恢复后自动推送闭环通知。
- **阿里云百炼 Token Plan 异构多模型预设**：控制台支持一键切换 `异构极速均衡（DeepSeek-V4.1-Flash + Qwen3.8-Flash + Qwen3.7-Plus）` / `全极速省额度` / `旗舰高精度` 并高亮显示当前生效预设。

---

## 二、快速开始（本地开发与演练）

### 1. 准备知识库
将企业业务文档与 FAQ 表格放入 `knowledge/` 目录（支持 `.xlsx`、`.csv`、`.docx`、`.md`、`.txt`；表格自动识别 `问题`、`答案`、`关键词` 列）：

```powershell
npm run kb:test -- "店里新到货怎么增加库存"
```

### 2. 配置环境变量
复制 `.env.example` 为 `.env`（云端部署参考 `.env.cloud.example`），重点配置：
- `RPA_WORKBENCH_URL`：企业七鱼工作台地址（如 `https://你的企业域名.qiyukf.com/chat/`）
- `AI_MODE=llm`、`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`、`LLM_VERIFY_MODEL`、`VISION_MODEL`
- 首次接入建议保持 `RPA_DRY_RUN=true`（仅填草稿演练），验证稳定后再在控制台切为「全自动发送」。

### 3. 启动服务
```powershell
npm install
npm run rpa        # 启动 Playwright 七鱼工作台 RPA + Web 控制台 (http://localhost:3000/console)
```

若仅需在本地测试回复效果与模拟对话（无需登录七鱼），可直接启动质量与学习台：
```powershell
npm run lab        # 打开本机测试台 http://127.0.0.1:3011/quality
```

---

## 三、常用命令

```powershell
npm run rpa              # 启动七鱼工作台 RPA 与 Web 控制台 (:3000)
npm run lab              # 独立启动质量与学习模拟台 (:3011，不连七鱼)
npm run dev              # 启动 OpenAPI + Webhook 服务端模式
npm run kb:test -- "问题" # 命令行测试知识库混合检索与重排命中
npm run typecheck        # TypeScript 静态类型检查
npm test                 # 运行全部 193 项单元与集成测试
npm run build            # 编译至 dist/
```

### 会话排查记忆

在概览的「查看上下文」或会话详情里查看「上轮排查摘要」。摘要根据已发送的回复及对应的客户反馈更新，区分客服建议、客户已尝试的操作和当前卡点。草稿未发送或被丢弃时不会提交本轮记忆。客户只说「试了」时，仅在上一条回复建议了唯一操作的情况下关联该操作。

同一七鱼会话的短期上下文窗口为 15 分钟。独立摘要最多保留最近 100 个会话、每个会话最近 8 个已尝试步骤和 3 个待确认建议。最后一次更新后 24 小时内，客户明确续问时可以恢复受控业务事实。摘要不保存聊天原句、原图或报错原文。启用文件状态存储时可跨重启恢复，原有七鱼会话归档策略保持不变。

系统识别到换题、会话结束或人工接管后清除原任务记忆。未解决时优先问还缺少的排查条件，已无合适追问时带摘要转人工。可通过 `node --import tsx --test tests/question-planner.test.ts` 离线核对。

### 评测与历史会话学习命令
- `npm run eval:long` / `npm run eval:long:offline`：运行 15 组多轮长对话（多问题、跨轮截图、改口换题）在线/离线评测。
- `npm run clinic:audit` / `npm run workflow:audit` / `npm run rank:audit`：校验业务分流、流程规则来源与检索精排效果。
- `npm run replay` / `npm run replay:compare` / `npm run replay:report`：基于已核对历史样本生成回放对比报告。
- [七鱼每日会话复盘](docs/七鱼每日会话复盘.md) 支持按坐席或全组补拉、追踪转接续聊、筛选未解决对话和复测原问。
- `npm run cases:desk` / `npm run cases:study` / `npm run cases:compare`：启动历史会话案例审核台（云端已适配 `config.ai` 模型，不再硬编码本机 Ollama）。

---

## 四、目录结构概览

```text
src/
  ai/           # 回复编排(orchestrator)、多问题拆解、智能追问规划器、视觉看图、双模型生成与质检
  config/       # 环境变量与动态运行配置加载(runtime-config.json)
  domain/       # 18 类光谱云诊业务流程规格(workflowSpecs)、业务规则与 SOP 剧本
  evaluation/   # 历史回放、长对话评测集与云端对照实验
  kb/           # 文档/表格加载、BM25+同义词混合检索、规则重排与已审核纠正库
  learning/     # 人工经验学习队列(handoffLearner)、实操截图手册(fieldGuides)与案例审核台
  rpa/          # Playwright 七鱼自动化、Web 控制台、质量台、noVNC 管理器、三层解决率与告警器
  store/        # SQLite 会话转接持久化(sqliteSessionArchive)与诊断槽位存储
tests/          # 193 项单元测试与集成测试（兼容无 knowledge/ 的 CI 环境）
docs/           # 产品设计文档、使用说明与分阶段改造计划
deploy/         # 阿里云 ECS 增量部署脚本
```
