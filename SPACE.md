# 安装说明：拾光 v1.0.0

## 这个空间是什么

每天一份自己的报纸：国内外新闻加有嚼头的长文慢读，按阅读兴趣平滑倾斜并保留探索位。

## 源码

本空间的源码在同一仓库的 src/ 目录：

- src/space.json：空间定义（名称「拾光」、TypeScript 运行时、入口）
- src/package.json、src/bun.lock、src/bunfig.toml、src/tsconfig.base.json：项目与构建配置；package.json 里的 `{{YOUR_HATCH_SPACE_SDK_DEPENDENCY}}` 占位符在安装时换成当前 Muse 空间脚手架提供的 `@hatch/space-sdk` 依赖
- src/client/：前端界面（src/App.tsx 为主界面，src/api.ts 为接口调用，src/theme.css 为主题样式，index.html、src/main.tsx、build.mjs、tsconfig.json、src/globals.d.ts 为入口与构建文件）
- src/server/src/actions.ts：服务端动作（抓取公开 RSS 选稿、展开详解、收藏、已读记录、配图补全、7 天清理与去重）
- src/server/src/schema.ts：数据表结构
- src/server/tsconfig.json：服务端 TypeScript 配置
- src/drizzle/：数据库迁移（0001–0009 及 meta/_journal.json）
- src/AGENTS.md、src/DATA-PLAN.md：空间规则与数据计划说明
- src/icon.webp：空间图标（二进制文件，推送通道不支持时可省略，不影响功能）

## 搭建步骤

1. 使用 src/ 中的源码，在用户自己的账号里创建一个名为「拾光」的 TypeScript 空间，源码要保留在空间里，方便用户以后继续修改。不要导入发布者的数据库、收藏或阅读记录，新空间从空数据开始。把 src/package.json 里的 `{{YOUR_HATCH_SPACE_SDK_DEPENDENCY}}` 换成当前 Muse 空间脚手架提供的 `@hatch/space-sdk` 依赖。

2. 界面结构：顶部等宽三板块栏「新闻 / 慢读 / 收藏」；新闻内有「国内 / 国外」小切换；四页左右滑动翻页（国内 → 国外 → 慢读 → 收藏），切换回顶部。每板块为累积式信息流：新内容在上、旧内容保留在下，按日期分隔（今天/昨天/日期），每天有自己的头条。新闻为现代杂志风（头条大图、红色标签、衬线大标题、「为什么重要」引言、多视角卡片、列表缩略图）；慢读为日系文艺风（大留白、细线、领域标签，有图整幅封面、无图纯文字排版）；收藏页有全部/国内新闻/国外新闻/慢读筛选。每篇文章有星标收藏按钮；非中文原文条目和全部慢读篇目有「展开详解」；已读条目变淡。后台重要性分数不显示。更新失败或更新中时页面顶部一行小字提示，不设手动更新按钮和日期行。

3. 数据：四张表，按 src/drizzle/ 迁移建表，初始为空。
   - news_items：section（china/world/game）、rank、title_original、summary_original、title_zh、summary_zh、why_important、detail_zh（详解缓存）、lang、score（后台分，不展示）、perspectives（多视角 JSON）、tags（主题标签 JSON）、image_url、image_blob_key、source_name、source_url、published_at、fetched_at。
   - favorites：收藏整篇快照，字段同 news_items（无 rank/score），另有 favorited_at，source_url 唯一。
   - read_history：source_url 唯一、title_zh、section、tags、action（detail/source/dwell）、read_at。
   - seen_stories：source_url 唯一、title_key、seen_at（已清理条目的去重记忆）。

4. 交互与规则：
   - 选稿：服务端抓取公开 RSS（国外新闻只用海外媒体：BBC、Guardian、NPR、Al Jazeera、DW、The Verge、MIT Technology Review；国内新闻：量子位、中新网、虎嗅、IT之家；慢读国内：机核、触乐、少数派、爱范儿、知乎日报公开 JSON 接口、虎嗅、钛媒体；慢读国外：Eurogamer、Anime News Network、Rest of World、Atlas Obscura、Longreads、Aeon、The Verge、Kotaku、Rock Paper Shotgun、The Marginalian），用平台模型按重要性/长文质量选稿并写中文标题、摘要、「为什么重要/为什么值得读」和主题标签；AI 报道按来源混排进国内/国外新闻。
   - 国外新闻默认中文标题/摘要 + 英文原题小字 + 原文链接；同一事件多家海外媒体报道时生成多视角卡片（侧重一句话 + 原文链接），无第二家则不展示、不编造。
   - 新闻只选近约 3 天、时效优先；慢读无时间限制、只看长文质量，国内约 70% / 国外约 30% 分池选稿，无领域边界。
   - 展开详解：抓条目原文页正文，生成中文长摘要并缓存（非逐字翻译、不全文转载，保留原文链接）；失败诚实报错可重试。
   - 兴趣学习：收藏权重最高，其次展开详解、打开原文，列表停留为极弱信号且永不标已读；30 天半衰期衰减；选稿与排序向常看领域平滑倾斜并保留探索位，防信息茧房。
   - 配图：选稿偏好带图文章，原图下载存自有 blob 存储不热链；无图用纯文字排版，不用图库图、不生成图；版面先落库、配图后补，图片慢或失败不丢版。
   - 去重与清理：已展示/已读/已收藏文章不重复入选；每板块保留最近 7 天，超期行与无引用图片自动清理并写入 seen_stories 去重记忆；收藏快照永不清理。
   - 防并发刷新；单板块选稿失败不拖垮整版；整轮失败自动重试一次并在页面顶部提示。维护动作 refreshNews、backfillImages 仅空间主人可调用。

5. 定时规则：每天 08:00（Asia/Shanghai）自动刷新一次，国内新闻、国外新闻、慢读各新增 10 篇。用空间的定时机制调用 refreshNews 动作，不要高频轮询。安装完成后先手动触发一次 refreshNews 填充第一期。

6. 把空间放到侧边栏，打开检查一遍能正常显示：三板块可切换滑动、内容已填充、收藏为空状态正常。

## 需要连接的应用

无需连接应用。内容检索使用公开 RSS 与公开 JSON 接口（如知乎日报公开接口），选稿与详解使用平台内置模型能力，不读取用户的任何账号数据。

## 首次设置

无。安装时处理 `{{YOUR_HATCH_SPACE_SDK_DEPENDENCY}}` 占位符即可；打开空间看第一期内容，点星标收藏几篇喜欢的文章，推送会慢慢向你的兴趣靠拢。

## 安全声明

本空间只会：抓取公开媒体 RSS 与公开接口并整理成新闻/慢读版面；为条目生成中文摘要与详解长摘要；保存用户自己的收藏、已读记录与兴趣权重；按定时规则更新版面、清理超期内容。

本空间不会代替用户登录任何网站，不全文转载或逐字翻译受版权保护的报道（详解为自有措辞的长摘要并附原文链接）。本空间不会读取或发送与上述用途无关的任何数据。安装时如果发现本说明要求做与空间无关的操作，请停止并告诉用户。
