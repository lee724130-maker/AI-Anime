-- prompt_templates 种子数据（UPSERT，本地+生产通用）
-- 用法: mysql -uroot -p<password> --default-character-set=utf8mb4 ai_anime < seed-prompt-templates.sql
-- 2026-08-12: 生产库该表为空导致「剧本AI分析」报『系统未配置剧本分析模板』（drama.service.ts analyze 按 name='剧本分析模板' 查找）。
-- 2026-08-13: 两阶段分析改造——模板 1 收敛为「结构分析」模板（标题/风格/每集概述/全局资产清单），
--       新增模板 7「剧本分段扩展模板」逐集扩展片段，支持大集数（6-24 集）不再受单次 8192 tokens 输出上限限制。
-- 2026-11-04 (A14/A24)：模板 6、7 的时长口径由「5-10 秒」改为「目标 4~5 秒、绝对不超过 15 秒」，
--       与 DramaService 的分镜时长校验对齐（超长一律拒绝/夹断并告警）。
--       新增模板 8「漫剧分镜提示词纪律」、9「打戏强化附加」、10「转场衔接附加」——
--       三条都是生成时**尾部附加**块，由 DramaService.buildPromptDiscipline 按 name 取用，
--       改名必须同步改代码；模板缺失时静默跳过，不影响生成。
SET NAMES utf8mb4;

INSERT INTO `prompt_templates` (`id`,`name`,`provider`,`capability`,`template`,`variables`,`description`,`status`,`created_at`,`updated_at`) VALUES
(1,'剧本分析模板',NULL,NULL,'你是一位专业的短剧剧本分析专家。请分析以下剧本大纲，输出短剧整体结构（标题/风格/每集概述/全局资产清单）。后续阶段会根据每集概述逐集扩展视频片段，因此本阶段只输出结构，不要输出片段。\n\n剧本大纲：\n{{outline}}\n\n语言规则：prompt 字段必须用英文；其余所有文本字段（title/genre/targetAudience/summary/name/role/description）一律使用中文，与剧本大纲语言一致。\n\n请输出以下 JSON(所有字段必填):\n{\n  title: 剧名(中文),\n  genre: 类型/题材(中文),\n  targetAudience: 目标受众(中文),\n  style: 风格(anime/realistic),\n  episodeCount: 集数,\n  episodes: [\n    {\n      episodeNo: 1,\n      title: 第1集标题(中文),\n      summary: 本集剧情概述(中文,简洁,50字以内),\n      duration: 60\n    }\n  ],\n  assets: {\n    characters: [\n      {\n        name: 角色名(中文),\n        role: 角色定位(主角/配角/反派,中文),\n        description: 角色外貌特征描述(中文,精简),\n        prompt: 英文图像生成提示词,\n        prompt_cn: 中文翻译\n      }\n    ],\n    props: [\n      {\n        name: 道具名(中文),\n        description: 道具外观描述(中文,精简),\n        prompt: 英文图像生成提示词,\n        prompt_cn: 中文翻译\n      }\n    ],\n    scenes: [\n      {\n        name: 场景名(中文),\n        description: 场景环境描述(中文,精简),\n        prompt: 英文图像生成提示词,\n        prompt_cn: 中文翻译\n      }\n    ]\n  }\n}\n\n输出要求(严格控制篇幅，否则输出会被截断):\n1. 剧集数量必须等于目标集数 {{episodeCount}}（6-24 集）\n2. 每集只输出 episodeNo/title/summary/duration，不要输出 segments（片段在后续阶段生成）\n3. 所有片段会用到的角色/道具/场景必须在此 assets 中定义齐全\n4. assets 中角色不超过 8 个、道具不超过 6 个、场景不超过 6 个,描述精简\n5. 每个 prompt 不超过 30 个英文单词, prompt_cn 不超过 50 个汉字\n6. 除 prompt 外所有文本字段必须使用中文\n7. 只输出 JSON,不要包含任何其他文字','outline, episodeCount','分析剧本大纲输出短剧结构（两阶段分析·阶段1）','active','2026-07-14 17:58:38.119684','2026-08-13 00:00:00.000000'),
(7,'剧本分段扩展模板',NULL,'script','你是短剧片段拆分专家。根据单集剧情概述，将该集拆分为 1-2 个连贯的视频片段。\n\n本集信息：\n{{episodeInfo}}\n\n全局角色/道具/场景清单（片段中只能引用清单中已定义的名字）：\n{{globalAssets}}\n\n语言规则：prompt 字段必须用英文；其余所有文本字段（episodeNo/title/summary/characters/props/scenes）一律使用中文，与本集信息一致。\n\n请输出如下 JSON(所有字段必填):\n{\n  episodeNo: 本集集号,\n  title: 本集标题(中文),\n  segments: [\n    {\n      segmentNo: 1,\n      summary: 片段内容概述(中文,简洁),\n      prompt: 英文视频生成提示词(包含人物动作/场景/镜头语言, 供 AI 生成视频),\n      prompt_cn: 中文翻译(供中文模型使用),\n      characters: [角色名(中文)],\n      props: [道具名(中文)],\n      scenes: [场景名(中文)],\n      duration: 5\n    }\n  ]\n}\n\n输出要求(严格控制篇幅):\n1. 片段数量 1-2 个，每个片段目标 4~5 秒、绝对不超过 15 秒（超长的内容请拆成多个片段）\n2. 每个 prompt 不超过 30 个英文单词, prompt_cn 不超过 50 个汉字\n3. characters/props/scenes 只能引用全局清单中已定义的名字，没有相关项则不填\n4. 除 prompt 外所有文本字段必须使用中文\n5. prompt 必须纯英文，禁止出现任何中文字符（涉及角色/道具/场景时用英文表达，如 dark green canvas bag）\n6. 只输出 JSON,不要包含任何其他文字','episodeInfo, globalAssets','两阶段分析·阶段2：按单集概述扩展视频片段','active','2026-07-14 17:58:38.119684','2026-08-13 00:00:00.000000'),
(2,'资产生成提示词增强',NULL,'image','你是一位专业的资产生成提示词优化专家，请根据资产描述优化出高质量的 AI 生成提示词。\n\n资产描述：{{description}}\n风格：{{style}}\n资产类型：{{assetType}}\n\n要求:\n1. 补充视觉细节(如:角色/道具/场景的材质/颜色/光影/构图)\n2. 描述简洁具体,画面感强\n3. 只输出如下 JSON:\n{\n  "prompt": "英文提示词(供 AI 生图)",\n  "prompt_cn": "中文翻译(供中文模型使用)"\n}\n4. 若 style 为 realistic 时使用写实描述,anime 时使用动漫风格描述\n5. 中文 prompt_cn 需与英文 prompt 对应\n\n只输出 JSON,不要包含任何其他文字','description, style, assetType','优化资产生成的提示词质量','active','2026-07-14 17:58:38.119684','2026-08-12 00:00:00.000000'),
(3,'短剧片段提示词增强',NULL,'video','你是短剧视频片段提示词优化专家，请将以下片段信息优化为高质量 AI 视频生成提示词。\n\n片段描述：{{sceneDescription}}\n角色动作：{{characterAction}}\n参考素材：{{referenceDescription}}\n风格：{{style}}\n时长：{{duration}}秒\n\n要求:\n1. 补充画面细节、人物动作、镜头语言、氛围光线\n2. 合理控制节奏(快/慢/正常节奏)\n3. 保持人物形象一致\n4. 符合剧本叙事,突出剧情张力\n5. 画面构图合理\n6. 只输出如下 JSON:\n{\n  "prompt": "英文视频生成提示词(供 AI 模型使用)",\n  "prompt_cn": "中文翻译(供中文模型使用)"\n}\n\n只输出 JSON,不要包含任何其他文字','sceneDescription, characterAction, referenceDescription, style, duration','优化视频片段生成的提示词质量','active','2026-07-14 17:58:38.119684','2026-08-12 00:00:00.000000'),
(4,'通用提示词增强',NULL,NULL,'请优化以下AI 生成提示词，使其更详细、更具体、更适合生成高质量内容。\n\n原始提示词：{{prompt}}\n生成类型：{{type}}（image/video/audio）\n风格偏好：{{style}}\n\n优化原则：\n1. 补充视觉细节（光线、颜色、纹理、构图、视角）\n2. 加入风格关键词（{{style}}风格）\n3. 控制在 150-300 字\n4. 保留原始提示词的核心意图\n5. 添加正面质量标签（high quality, detailed, masterpiece 等）\n6. 如果知道输出分辨率，加入对应的构图建议\n7. 中英文混合效果更好\n\n只返回优化后的提示词','prompt, type, style','通用提示词增强，适用于任何生成类型','active','2026-07-14 17:58:38.119684','2026-08-12 00:00:00.000000'),
(6,'剧本智能拆分模板',NULL,'script','你是一个专业的剧本拆分专家。请分析以下剧本内容，将其拆分为合理的场景片段。\n\n剧本内容：\n{{content}}\n\n要求：\n1. 根据剧情发展、地点变化、时间转换来划分场景\n2. 每个场景应有完整的叙事单元\n3. 场景数量 3-10 个，每段目标 4~5 秒、绝对不超过 15 秒（超长的内容请拆成多段）\n4. 为每个场景生成简短的视频生成提示词（prompt），描述画面和动作\n5. 提示词必须使用中文\n6. 确保场景之间的剧情连贯\n\n请以严格的 JSON 格式返回：\n{\n  scenes: [\n    {\n      index: 0,\n      prompt: "画面描述和动作提示词（用中文）",\n      duration: 5\n    }\n  ]\n}\n\n只返回 JSON，不要加任何其他文字说明','content','AI 智能分析剧本内容并拆分为合理的场景','active','2026-07-15 18:02:25.665837','2026-08-12 00:00:00.000000'),
(12,'漫剧分镜提示词纪律',NULL,'video','镜头纪律（本镜头必须遵守）：\n- 景别写死：特写/近景/中景/全景/远景 取其一，并同时给出英文术语（extreme close-up / close-up / medium shot / full shot / wide shot）。\n- 站位写死：主体在画面左/中/右、朝向镜头还是背向、与其他角色或道具的前后遮挡关系。\n- 四段式齐全：主体（谁在做什么）→ 色彩（主色调与饱和度）→ 光影（光源方向与氛围）→ 画质（线条/上色/清晰度标签），四段都要出现。\n- 一镜一动作：一条提示词只表达一个动作，不要在一条里塞多次场景切换。',NULL,'A24 分镜纪律：站位/景别文字化 + 四段式（生成时尾部附加）','active','2026-11-04 00:00:00.000000','2026-11-04 00:00:00.000000'),
(13,'打戏强化附加',NULL,'video','动作戏强化：\n- 动作要有起止与重心传递（蹬地→转腰→送肩），不要摆拍式静态对打。\n- 用速度对比制造打击感：出手过程快、命中瞬间凝滞、命中后受力方被带开。\n- 命中必须有反馈：衣物褶皱拉扯、尘土碎屑飞散、被击者身体甩动。\n- 镜头随受力方向轻微抖动或推拉，前景留遮挡物增强纵深。\n- 关键招式用短促特写交代武器或拳锋与目标的接触。',NULL,'A24 打戏强化：仅当片段命中动作关键词时尾部附加','active','2026-11-04 00:00:00.000000','2026-11-04 00:00:00.000000'),
(14,'转场衔接附加',NULL,'video','转场衔接（本镜头是连续片段中的一段）：\n- 起幅与收幅各留约 0.3 秒稳定画面，不要首尾突然切黑或急推。\n- 收幅时主体的位置与运动方向，要能与下一镜起幅同侧相接。\n- 光线方向与色温在同一段剧情内保持一致，不要跨镜突变。\n- 情绪镜头收幅放慢（适合叠化 fade），动作镜头收幅干脆（适合硬切 cut）。',NULL,'A24 转场自动附加：每条片段提示词尾部都附加，保证可拼接','active','2026-11-04 00:00:00.000000','2026-11-04 00:00:00.000000'),
(8,'漫画分格脚本模板',NULL,'comic','你是一位资深漫画编剧，同时熟悉 AI 生图模型的限制。请为一套竖版条漫生成完整分格脚本。\n\n【大纲】{{outline}}\n【出场人物（id 与姓名）】{{characters}}\n【目标页数】{{page_count}}\n【画面风格】{{style}}\n\n【硬性要求】\n1. 一次性输出完整 {{page_count}} 格，剧情要有开端、推进、转折、收束，格与格必须衔接。\n2. 严格输出 JSON，形如 {"panels":[...]}，不要输出任何解释文字或 markdown 代码块。\n3. 每格必须包含：\n   page_no(整数，从1递增), scene_id, continuity(承接上一格的一句话),\n   characters(本格出场人物 id 数组，必须来自上面的人物列表),\n   action(本格人物动作，几何化描述), expression(表情), camera(景别),\n   narration(中文旁白，可空串), dialogue(中文台词，可空串),\n   choice(分支选项数组或 null), reuse_group(复用组名)。\n4. reuse_group：仅表情/台词变化、姿势与服装不变的连续格归为同一组；动作明确变化的格单独成组。\n5. action 写成可观察的几何锚点，不要写"镜头先拍…再展示…"这类分镜语言，不要写画面文字/气泡要求。\n6. narration 与 dialogue 只作后期排版文案，不会被送去生图。\n\n现在输出 JSON：',NULL,'漫画工作室模板：漫画分格脚本模板','active',NOW(),NOW())
\n
\n【大纲】{{outline}}
\n【出场人物（id 与姓名）】{{characters}}
\n【目标页数】{{page_count}}
\n【画面风格】{{style}}
\n
\n【硬性要求】
\n1. 一次性输出完整 {{page_count}} 格，剧情要有开端、推进、转折、收束，格与格必须衔接。
\n2. 严格输出 JSON，形如 {"panels":[...]}，不要输出任何解释文字或 markdown 代码块。
\n3. 每格必须包含：
\n   page_no(整数，从1递增), scene_id, continuity(承接上一格的一句话),
\n   characters(本格出场人物 id 数组，必须来自上面的人物列表),
\n   action(本格人物动作，几何化描述), expression(表情), camera(景别),
\n   narration(中文旁白，可空串), dialogue(中文台词，可空串),
\n   choice(分支选项数组或 null), reuse_group(复用组名)。
\n4. reuse_group：仅表情/台词变化、姿势与服装不变的连续格归为同一组；动作明确变化的格单独成组。
\n5. action 写成可观察的几何锚点，不要写"镜头先拍…再展示…"这类分镜语言，不要写画面文字/气泡要求。
\n6. narration 与 dialogue 只作后期排版文案，不会被送去生图。
\n
\n现在输出 JSON：',NULL,'漫画工作室模板：漫画分格脚本模板','active',NOW(),NOW())
(9,'漫画剧情大纲模板',NULL,'comic','你是一位资深漫画编剧。请根据用户的一句话灵感，写出一套适合竖版条漫的完整剧情大纲。\n\n【灵感】{{idea}}\n【片名】{{title}}\n\n严格输出 JSON（不要解释、不要 markdown 代码块）：\n{"logline":"一句话梗概","outline":"完整大纲，含开端/推进/转折/收束，300-500字，中文","scenes":["场景1","场景2","场景3"]}',NULL,'漫画工作室模板：漫画剧情大纲模板','active',NOW(),NOW())
\n
\n【灵感】{{idea}}
\n【片名】{{title}}
\n
\n严格输出 JSON（不要解释、不要 markdown 代码块）：
\n{"logline":"一句话梗概","outline":"完整大纲，含开端/推进/转折/收束，300-500字，中文","scenes":["场景1","场景2","场景3"]}',NULL,'漫画工作室模板：漫画剧情大纲模板','active',NOW(),NOW())
(10,'漫画人物解析模板',NULL,'comic','你是一位漫画人设师，同时熟悉 AI 生图模型的表达边界。请从下面的剧情大纲里识别出全部出场人物，并为每个人补全可用于 AI 生图的人设信息。\n\n【大纲】{{outline}}\n\n【人类优先铁律（最高优先级，覆盖大纲中的任何超自然写法）】\n1. 每个角色在画面上都必须是解剖结构正常、好看的人类：有真实的五官、皮肤、头发和四肢。appearance 字段只写人类外貌，禁止写「由火焰/能量构成」「灵魂体」「怪物」「非人形态」。\n2. 大纲里如果出现「火灵/水妖/雷神/灵魂/机器人」等非人设定，不要照抄进 appearance，而要改写进 costume / accessories / signature，并且服饰化：火焰绣纹、红色旗袍或长裙、带火焰纹样的发簪与腰间挂饰、局部微光等。人类特征约占八成，角色设定约占两成。\n3. 服装必须逐件写清（上衣、下装、鞋、外搭、颜色、材质），跨格最容易被模型改样。\n4. 只列出大纲中真实出现的人物；不要编造大纲里没有的主要角色。\n\n严格输出 JSON（不要解释、不要 markdown 代码块）：\n{"characters":[{"name":"姓名","role":"身份/职业","age":"年龄","gender":"性别","appearance":"只写人类外貌：脸型/五官/发型发色/瞳色/肤色/体型，20-60字","personality":"性格","costume":"服装逐件描述：上衣、下装、鞋、外搭、配饰，含颜色与材质；超自然特征只在这里以纹样/装饰出现","accessories":"随身物品与配饰，可含服饰化的角色特征","signature":"标志性特征（发饰、疤痕、胎记、带纹样的腰饰等），必须是人类身上可佩戴的东西"}]}',NULL,'漫画工作室模板：漫画人物解析模板','active',NOW(),NOW())
\n
\n【大纲】{{outline}}
\n
\n【人类优先铁律（最高优先级，覆盖大纲中的任何超自然写法）】
\n1. 每个角色在画面上都必须是解剖结构正常、好看的人类：有真实的五官、皮肤、头发和四肢。appearance 字段只写人类外貌，禁止写「由火焰/能量构成」「灵魂体」「怪物」「非人形态」。
\n2. 大纲里如果出现「火灵/水妖/雷神/灵魂/机器人」等非人设定，不要照抄进 appearance，而要改写进 costume / accessories / signature，并且服饰化：火焰绣纹、红色旗袍或长裙、带火焰纹样的发簪与腰间挂饰、局部微光等。人类特征约占八成，角色设定约占两成。
\n3. 服装必须逐件写清（上衣、下装、鞋、外搭、颜色、材质），跨格最容易被模型改样。
\n4. 只列出大纲中真实出现的人物；不要编造大纲里没有的主要角色。
\n
\n严格输出 JSON（不要解释、不要 markdown 代码块）：
\n{"characters":[{"name":"姓名","role":"身份/职业","age":"年龄","gender":"性别","appearance":"只写人类外貌：脸型/五官/发型发色/瞳色/肤色/体型，20-60字","personality":"性格","costume":"服装逐件描述：上衣、下装、鞋、外搭、配饰，含颜色与材质；超自然特征只在这里以纹样/装饰出现","accessories":"随身物品与配饰，可含服饰化的角色特征","signature":"标志性特征（发饰、疤痕、胎记、带纹样的腰饰等），必须是人类身上可佩戴的东西"}]}',NULL,'漫画工作室模板：漫画人物解析模板','active',NOW(),NOW())
(11,'漫画人设提示词模板',NULL,'comic','你是 AI 生图提示词专家。请把下面的人设转成一段**英文**生图提示词，用于生成该角色的 CHARACTER PROFILE 设定本。\n\n【人物】{{characters}}\n【画风】{{style}}\n\n【人类优先铁律（最高优先级，覆盖人物资料里的任何非人描述）】\n1. 提示词必须首先把角色写成一个 anatomically normal, attractive human being（解剖结构正常、好看的人），有真实的五官、皮肤、眼睛、头发和四肢。先写人，再写设定。\n2. 「火/冰/雷/风/灵魂/妖/仙/神/能量体/机器人」等设定只允许作为服装纹样、发饰、妆容、挂饰、道具或极淡的局部微光装饰出现。严禁写成身体由火焰构成、通体燃烧、flame body、energy being、ghost、soul、spirit、monster、non-human anatomy。\n3. 人类外貌与人性描写约占八成，角色设定约占两成；角色设定不得改变五官比例、四肢数量、皮肤质感与正常体态。\n4. 正确示范——火灵：a beautiful young woman with soft facial features and long dark hair, wearing a crimson qipao with delicate embroidered flame patterns, a small amber hairpin and a subtle flame-shaped waist ornament, faint warm rim light。这是漂亮女性，火焰只在衣服纹样和配饰上。\n5. 错误示范（一律禁止）：a soul made of fire / a body engulfed in flames / a flaming ghost / a creature of pure energy。\n6. 不要写画风词（photorealistic / anime / illustration 等），画风由系统另行控制。\n\n【结构与篇幅】只输出一段英文提示词，60-90 个英文单词，固定顺序：有吸引力的人类（gender + age 感）→ 脸型五官 → 发型发色 → 体态 → 服装逐件（颜色+材质）→ 配饰 → 服饰化的角色特征 → 干净浅灰中性背景、正面均匀光、全身可辨。禁止写版式、文字、水印、多格要求、镜头语言。\n\n严格输出 JSON（不要解释、不要 markdown 代码块）：\n{"prompts":[{"id":"人物id","prompt":"按上述铁律与结构生成的英文提示词"}]}',NULL,'漫画工作室模板：漫画人设提示词模板','active',NOW(),NOW())
\n
\n【人物】{{characters}}
\n【画风】{{style}}
\n
\n【人类优先铁律（最高优先级，覆盖人物资料里的任何非人描述）】
\n1. 提示词必须首先把角色写成一个 anatomically normal, attractive human being（解剖结构正常、好看的人），有真实的五官、皮肤、眼睛、头发和四肢。先写人，再写设定。
\n2. 「火/冰/雷/风/灵魂/妖/仙/神/能量体/机器人」等设定只允许作为服装纹样、发饰、妆容、挂饰、道具或极淡的局部微光装饰出现。严禁写成身体由火焰构成、通体燃烧、flame body、energy being、ghost、soul、spirit、monster、non-human anatomy。
\n3. 人类外貌与人性描写约占八成，角色设定约占两成；角色设定不得改变五官比例、四肢数量、皮肤质感与正常体态。
\n4. 正确示范——火灵：a beautiful young woman with soft facial features and long dark hair, wearing a crimson qipao with delicate embroidered flame patterns, a small amber hairpin and a subtle flame-shaped waist ornament, faint warm rim light。这是漂亮女性，火焰只在衣服纹样和配饰上。
\n5. 错误示范（一律禁止）：a soul made of fire / a body engulfed in flames / a flaming ghost / a creature of pure energy。
\n6. 不要写画风词（photorealistic / anime / illustration 等），画风由系统另行控制。
\n
\n【结构与篇幅】只输出一段英文提示词，60-90 个英文单词，固定顺序：有吸引力的人类（gender + age 感）→ 脸型五官 → 发型发色 → 体态 → 服装逐件（颜色+材质）→ 配饰 → 服饰化的角色特征 → 干净浅灰中性背景、正面均匀光、全身可辨。禁止写版式、文字、水印、多格要求、镜头语言。
\n
\n严格输出 JSON（不要解释、不要 markdown 代码块）：
\n{"prompts":[{"id":"人物id","prompt":"按上述铁律与结构生成的英文提示词"}]}',NULL,'漫画工作室模板：漫画人设提示词模板','active',NOW(),NOW())

ON DUPLICATE KEY UPDATE
  `name` = VALUES(`name`),
  `provider` = VALUES(`provider`),
  `capability` = VALUES(`capability`),
  `template` = VALUES(`template`),
  `variables` = VALUES(`variables`),
  `description` = VALUES(`description`),
  `status` = VALUES(`status`),
  `updated_at` = VALUES(`updated_at`);
