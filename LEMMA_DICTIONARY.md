# 离线词形还原词库：构建、验证与更新

## 运行时结构

插件仍然完全离线运行，不调用大模型、在线还原接口、Python、Stanza 或 WordNet：

```text
lemma_dict.json 精确映射
→ 已知词头/独立形式保留
→ 仅对词表外单词执行“词头校验后的保守后缀规则”
→ 无法确认则保留原词
```

两个 JSON 在构建 xpi 时打入插件。`src/modules/lemmatize.ts` 只负责毫秒级本地查询，原始 SPECIALIST、ECDICT 和 WordNet 文件不会进入 xpi。

## 数据来源与职责

- **SPECIALIST Lexicon 2026 `inflVars.data`**：唯一主词库。使用六列中的变形、类别、EUI 和未变形词头。
- **wordfreq**：同一 EUI 有多个拼写时优先选择常见形式，例如 `calorie` 而不是 `calory`。
- **ECDICT**：辅助候选排序，独立检查词头和 `exchange` 词形关系；不会自动覆盖主库。
- **WordNet 3.0 Morphy**：独立交叉验证；不会自动覆盖主库。
- **`scripts/lemma_policy.py`**：v0.3.8 已审核的一词一结果兼容策略。它是冻结基线，不是日常补充遗漏单词的入口。

所有外部文件的 URL、版本、字节数和 SHA-256 记录在 `scripts/lemma_sources.lock.json`。缓存位于 `scripts/.lemma_sources/`，已被 Git 忽略。

## 日常重建：不改变数据版本

在 Windows 项目根目录双击：

```text
scripts\update-lemma.bat
```

或在终端执行：

```powershell
python -m pip install -r scripts/lemma-requirements.txt
python scripts/update_lemma_sources.py
python scripts/build_lemma_dict.py --publish
npm run build
```

流程为：

1. 校验缓存及 SHA-256；缓存缺失时按锁定 URL 重新下载。
2. 在 `scripts/.lemma_build/` 生成临时 JSON，不直接覆盖正式文件。
3. 用临时 JSON 执行 `lemma_testcases.txt` 的运行时回归。
4. 执行结构检查以及 ECDICT、WordNet 独立交叉验证。
5. 全部必要检查通过后，才原子替换 `src/data/` 中的正式 JSON。
6. 构建 xpi 并执行 TypeScript 类型检查。

任一步失败都会停止。回归或验证失败时不会替换正式 JSON。

仅构建和检查临时表、不发布：

```powershell
python scripts/build_lemma_dict.py
```

## 升级数据源

普通重建不会追逐上游最新文件。只有明确要升级版本时才使用 `--refresh`：

```powershell
# 同时刷新当前 SPECIALIST、ECDICT、WordNet 的缓存与哈希
python scripts/update_lemma_sources.py --refresh

# 例如升级到未来发布的 SPECIALIST 2027
python scripts/update_lemma_sources.py --refresh --specialist-year 2027
```

也可以把相同参数传给一键批处理：

```powershell
scripts\update-lemma.bat --refresh --specialist-year 2027
```

新年度的下载地址由脚本生成；下载失败或哈希不一致时不会更新锁文件。升级后必须查看完整差异和交叉验证报告，不能只依据回归数量判断质量。

## 报告

最新报告位于 `reports/lemma/`：

- `build-report.json`：原始行数、过滤数、映射数、策略决策和输出大小。
- `validation-report.md`：可读结论与独立来源差异摘要。
- `validation-summary.json`：机器可读的验证指标。
- `validation-errors.csv`：结构性错误；非空即禁止发布。
- `conflicts.csv`：跨 EUI/词性的多候选记录。
- `variant-resolutions.csv`：同 EUI 拼写变体及自动选择结果。
- `changes.csv`：相对上一版正式词库的新增、删除、修改全量差异。
- `frequency-switches.csv`：规则选择与词频选择不同的记录。
- `both-irregular-kept.csv`：为防误改而保留的独立词头。
- `ecdict-disagreements.csv`、`wordnet-disagreements.csv`：独立来源差异，仅供审查。
- `ecdict-candidate-additions.csv`：可能的覆盖补充，不会自动并入。

## 质量边界

回归测试通过不代表所有英语单词都已证明正确。项目分别跟踪覆盖、冲突和错误，不强行给每个输入生成不同原形。对于无法由词库自动证明的情况，宁可保留输入，也不取第一个候选或用在线模型猜测。

SPECIALIST 的再分发条款、版本、哈希和修改说明见 `THIRD_PARTY_LICENSES.md` 及 `licenses/`。
