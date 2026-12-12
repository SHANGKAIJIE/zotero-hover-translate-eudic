/* eslint-disable no-undef */
// Default preferences. Keys are relative to prefsPrefix
// (extensions.zotero.hovertranslateeudic).

// ---- 3.1 基础功能设置 ----
pref("enableHoverTranslate", true);
pref("triggerMode", "hover"); // "hover" | "modifier" | "click"
pref("modifierCtrl", false);
pref("modifierAlt", false);
pref("modifierShift", false);
pref("enableHighlight", false);
pref("highlightColor", "rgba(255,233,79,1.0)");
pref("hoverDelay", 900);
pref("disableOnSelection", true); // 划词时禁用悬停弹窗（避免与划词翻译弹窗冲突）
pref("enablePronunciationButton", false); // 悬停弹窗中显示发音按钮
pref("enableAutoPronunciation", false);   // 取词后自动播放发音（不依赖发音按钮开关）
pref("pronunciationShortcut", "");        // 发音快捷键：留空不启用；如 "A" 或 "Ctrl+Shift+A"（与加词快捷键互斥）
pref("popupAutoCloseDelay", 30); // 秒
pref("popupPosition", "top");    // 弹窗位置：top=单词上方（默认）| bottom=单词下方
pref("translateDisplayMode", "simple"); // simple | full
pref("translateEngine", "dict");          // "dict" | "translate"

// ---- 3.2 生词本设置 ----
pref("wordbookPlatform", "eudic"); // "eudic" | "maimemo" | "local" | "shanbay" | "zotero"
// Local
pref("localSavePath", "");
pref("enableEudicSync", false);
// Zotero 笔记
pref("zoteroNoteTitle", "生词本"); // Zotero 笔记平台：笔记标题（= 生词本名）
pref("addWordShortcut", "");       // 加词快捷键：留空不启用；如 "A" 或 "Ctrl+Shift+A"
// Eudic
pref("eudicToken", "");
pref("eudicCategoryId", "0");
pref("eudicCategoryName", "默认生词本");
// Maimemo
pref("maimemoToken", "");
pref("maimemoCategoryId", "");
pref("maimemoCategoryName", "");
// Shanbay
pref("shanbayToken", "");
pref("shanbayCategoryId", "default");
pref("shanbayCategoryName", "默认生词本");
pref("eudicLanguage", "en"); // en | fr | de | es
pref("buttonShowScene", "both"); // both | hover | selection
pref("wordButtonPosition", "right"); // left | right
pref("addWordMode", "manual"); // manual | auto
pref("lemmaMode", "lemma"); // lemma | inflected（云词本主平台，如欧路）
pref("lemmaModeLocal", "lemma"); // lemma | inflected（本地生词表 / Zotero 笔记，与主平台相互独立）
// 同步至本地（平台为欧路/扇贝/墨墨时显示）：不同步 / 本地生词表 / Zotero 笔记
pref("syncToLocal", "none"); // "none" | "local" | "zotero"（默认不同步）

// ---- 3.2.3 术语库设置 ----
pref("enableTerminology", false);          // 开启术语库（总开关）
pref("terminologyPlatform", "local");      // 术语库平台："local" | "zotero"
pref("terminologyLocalSavePath", "");      // 术语库本地存储路径（空 = ProfD + hover-translate-eudic-terminology.csv）
pref("terminologyNoteTitle", "术语库");     // 术语库笔记名称

// ---- 3.2.5 生词本面板设置 ----
pref("enableWordbookPanel", false);  // 开启右侧信息栏的生词本面板
pref("panelFontSize", 15);           // 面板卡片字体大小（9-24）
pref("panelHidePhon", false);        // 隐藏音标（跨重启记忆）
pref("panelHideExp", false);         // 隐藏释义（跨重启记忆）
pref("panelHidePlay", false);        // 隐藏发音播放图标（跨重启记忆）
pref("panelHideAbbr", false);        // 隐藏缩写（术语库模式，跨重启记忆）
pref("panelWordScope", "current");   // 面板生词范围：all=所有条目 | current=仅当前条目（默认）
pref("panelSortMode", "reverse");    // 面板排序：reverse=倒序(默认,最新在前) | forward=顺序 | alpha=字母序
pref("panelContentMode", "wordbook"); // 侧边栏面板内容：wordbook=生词本 | terminology=术语库

// ---- 3.2.6 复习设置（背诵功能）----
pref("reciteAutoSpeakWord", true);        // 单词自动发音（总开关）
pref("reciteAutoSpeakBefore", true);      // 显示答案前自动发音（单词正面）
pref("reciteAutoSpeakAfter", false);      // 显示答案后自动发音（单词翻面）
pref("reciteAutoSpeakSentence", false);   // 例句自动发音（翻面后念例句）
pref("reciteShowSentence", true);         // 显示例句（总开关，控制例句区显示）
pref("reciteSentenceSpeakRate", "normal");// 例句发音速度：slow | normal | fast
pref("reciteSyllableSplit", true);        // 音节拆分（显示答案后自动拆分音节）
pref("reciteOrder", "reviewFirst");       // 学习顺序：reviewFirst=复习优先 | mixed=混合学习 | newFirst=新词优先
pref("reciteAccent", "us");               // 单词口音：us=美音 | uk=英音
pref("reciteSpeakRate", "normal");        // 单词发音速度：slow | normal | fast
pref("reciteMode", "recognition");        // 学习模式：recognition=再认 | spelling=拼写
pref("reciteSentenceSource", "original"); // 例句来源：original=原文 | dict=词典
pref("reciteDictSentenceSource", "bing"); // 词典例句通道：bing=必应双语 | youdao=有道词典双语
pref("reciteDailyNew", 20);                // 每日新词数
pref("reciteDailyLimit", 50);             // 每日复习上限
pref("reciteDesiredRetention", 0.9);      // 目标留存率（FSRS）
pref("reciteRemind", "none");             // 背单词提醒：none | firstOpen | everyOpen

// ---- 3.3 注释设置 ----
pref("enableAnnotationSync", false);              // 加入生词本时同步添加到注释（总开关）
pref("enableAnnotationTranslate", false);         // 自动翻译注释
pref("annotationTranslatePosition", "comment");   // comment | body（翻译保存位置：评论/正文）
pref("annotationTranslatePositionInBody", "before"); // before | after（翻译保存顺序：仅 body 时生效）
pref("annotationSeparatorMode", "newline");       // newline | separator（分隔方式）
pref("annotationSeparator", "\n\n");              // 分隔符（原文与翻译之间，仅 separator 模式生效）
pref("annotationWordPosition", "none");           // none | comment（单词保存位置：仅 comment 时生效）
pref("annotationMarkType", "highlight");          // highlight | underline（标注方式）
pref("annotationColor", "#ffd400");               // 标注颜色（hex 格式）
pref("enableAnnotationAutoTag", false);           // 翻译后自动为注释添加标签
pref("annotationTagName", "单词");                // 标签名称
// 术语注释（加入术语库时同步添加到注释）
pref("enableTerminologyAnnotationSync", false);   // 加入术语库时同步添加到注释（总开关）
pref("terminologyMarkType", "highlight");          // 术语标注方式：highlight | underline
pref("terminologyColor", "#ffd400");               // 术语标注颜色（hex 格式）
pref("terminologyTagName", "术语");                // 术语标签名称
// 术语注释的翻译设置（与生词注释完全独立，两框互不干扰）
pref("terminologyAnnotationTranslate", false);     // 术语注释：自动翻译
pref("terminologyTranslatePosition", "comment");   // comment | body（翻译保存位置）
pref("terminologyTranslatePositionInBody", "before"); // before | after（翻译保存顺序）
pref("terminologySeparatorMode", "newline");       // newline | separator（分隔方式）
pref("terminologySeparator", "\n\n");              // 分隔符
pref("terminologyWordPosition", "none");           // none | comment（原文保存位置）
pref("terminologyAnnotationAutoTag", false);       // 术语注释：翻译后自动添加标签
pref("hideNoteIcon", false);                      // 隐藏便签图标（总开关）
pref("hideNoteIconMode", "word");                 // word | all（隐藏范围：仅隐藏单词文本 / 仅隐藏全部文本）
pref("hideNoteIconNotes", false);                 // 独立便签图标：是否隐藏（不受隐藏范围限制）
pref("annotationTrackedIDs", "{}");               // 本插件创建注释的 ID 跟踪列表：JSON {"附件itemID": ["KEY", ...]}

// ---- 3.4 导出设置 ----
pref("exportContent", "wordbook");     // 导出内容：wordbook=生词本 | terminology=术语库
pref("exportAutoReveal", true);
pref("exportSavePath", "");

// ---- 设置面板状态 ----
pref("prefActiveTab", "basic");
