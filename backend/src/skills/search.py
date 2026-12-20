"""Bilingual, local keyword matching over the public catalog's metadata."""
import json
import re
import unicodedata
from functools import lru_cache


# The first phrase is the GitHub search term. Alternatives within a concept
# count only once. Related tool names (e.g. TikZ) expand broad queries in
# one direction, so a request specifically for TikZ stays specific.
CONCEPTS = (
    ("literature review", "文献综述", "综述", "文献回顾", "系统综述", "系统性综述", "systematic review", "literature reviews"),
    ("literature search", "文献检索", "文献搜索", "搜论文", "找论文", "查文献", "查论文", "文献调研", "论文检索", "学术搜索",
     "paper search", "literature discovery", "academic search"),
    ("citation", "引用管理", "参考文献", "文献管理", "引文管理", "文献引用", "引用", "引文", "bibliography", "citations",
     "reference management", "citation management"),
    ("citation check", "引用核查", "引用核验", "参考文献核查", "文献核验", "citation verification", "reference check"),
    ("paper reading", "论文阅读", "读论文", "论文精读", "文献阅读", "paper reader", "paper analysis"),
    ("paper summary", "论文摘要", "论文总结", "论文概括", "文献摘要", "论文解读", "paper summarizer", "paper summarization"),
    ("academic writing", "论文写作", "写论文", "学术写作", "论文撰写", "paper writing", "scientific writing", "research writing"),
    ("peer review", "同行评审", "审稿", "评审", "论文审查", "paper review", "paper reviewer"),
    ("rebuttal", "审稿回复", "回复审稿人", "回复审稿意见", "response letter"),
    ("proofreading", "论文润色", "润色", "校对", "英文润色", "学术润色", "polishing"),
    ("paper revision", "论文修订", "论文修改", "改论文", "manuscript revision"),
    ("latex", "排版", "论文排版", "学术排版"),
    ("scientific figures", "画图", "绘图", "作图", "图表", "科研绘图", "科研作图", "科研画图", "论文绘图", "论文插图",
     "科学绘图", "学术绘图", "论文配图", "科研可视化", "科学可视化", "绘制图表", "scientific plotting", "scientific figure",
     "scientific visualization", "scientific visualizations", "scientific visualisation", "academic plotting"),
    ("scientific diagram", "科研示意图", "科学示意图", "机制图", "scientific diagrams", "scientific schematic"),
    ("flowchart", "流程图", "技术路线图", "flow diagram", "flow chart"),
    ("visualization", "可视化", "数据可视化", "visualisation", "data visualization", "data visualisation"),
    ("data analysis", "数据分析", "数据处理", "data analytics", "data processing", "探索性数据分析"),
    ("data cleaning", "数据清洗", "数据预处理", "data preprocessing", "data wrangling"),
    ("statistical analysis", "统计分析", "统计检验", "统计学", "统计", "statistics"),
    ("experimental design", "实验设计", "设计实验", "experiment design", "design of experiments"),
    ("ablation study", "消融实验", "消融分析", "ablation studies", "ablation"),
    ("hypothesis generation", "假设生成", "提出假设", "研究假设"),
    ("reproducibility", "可复现", "实验复现", "论文复现", "复现", "replication", "reproduce"),
    ("machine learning", "机器学习"),
    ("deep learning", "深度学习", "神经网络", "neural network"),
    ("llm", "大模型", "大语言模型", "语言模型", "large language model"),
    ("research proposal", "开题报告", "课题申请", "研究计划", "基金申请", "grant writing", "grant proposal"),
    ("journal submission", "投稿", "论文投稿", "期刊投稿", "选刊", "期刊选择", "journal selection", "cover letter"),
    ("translation", "翻译", "论文翻译", "学术翻译", "translate"),
    ("presentation", "学术汇报", "学术演示", "幻灯片", "答辩", "组会汇报", "slides"),
    ("academic poster", "学术海报", "会议海报", "科研海报", "scientific poster", "research poster"),
    ("knowledge management", "知识管理", "知识库", "笔记", "knowledge base", "research notes"),
    ("knowledge graph", "知识图谱", "知识图谱构建", "knowledge graphs"),
    ("patent search", "专利检索", "专利搜索", "patent research"),
    ("dataset", "数据集", "datasets"),
    ("time series", "时间序列", "时序分析", "timeseries"),
    ("causal inference", "因果推断", "因果分析", "因果推理", "causal analysis"),
    ("natural language processing", "自然语言处理", "文本分析", "nlp"),
    ("computer vision", "计算机视觉", "视觉识别"),
    ("bioinformatics", "生物信息学", "生信分析", "生信"),
    ("econometrics", "计量经济学", "计量经济", "econometric"),
    ("automation", "科研自动化", "自动化", "工作流", "workflow"),
    ("math", "数学推导", "公式推导", "数学", "公式", "equation"),
    ("code implementation", "代码实现", "代码生成", "编程", "coding"),
    ("meta analysis", "元分析", "荟萃分析"),
    ("academic research", "学术研究", "科学研究", "科研助手", "research assistant"),
    ("writing", "写作", "撰写"),
    ("literature", "文献"),
)
RELATED = {
    "literature review": ("scoping review", "evidence review", "related work", "meta analysis"),
    "literature search": ("literature lookup", "research lookup", "scholar", "arxiv", "pubmed", "openalex", "crossref"),
    "citation": ("bibtex", "biblatex", "bibliographic", "zotero", "pyzotero", "endnote", "reference manager"),
    "citation check": ("verify bibtex", "citation checker", "citation validation"),
    "paper summary": ("abstract", "summarize paper"),
    "academic writing": ("paper writer", "paper write", "manuscript", "thesis"),
    "peer review": ("reviewer", "reviewers", "review manuscript", "paper audit"),
    "proofreading": ("proofread", "polish", "humanizer"),
    "latex": ("overleaf", "typeset"),
    "scientific figures": ("plotting", "figure generator", "figure prep", "scientific diagram", "tikz", "pgfplots",
                           "matplotlib", "seaborn", "plotly", "ggplot", "ggplot2", "figures", "visualization", "visualisation"),
    "flowchart": ("mermaid", "drawio", "graphviz"),
    "visualization": ("科研绘图", "plotting", "matplotlib", "seaborn", "plotly", "ggplot2"),
    "data cleaning": ("clean data", "data cleaner", "tabular cleanup", "missing data", "imputation",
                      "dataset curation", "data quality"),
    "statistical analysis": ("statistical", "regression", "bayesian"),
    "experimental design": ("ablation", "hypothesis generation"),
    "research proposal": ("nsfc",),
    "presentation": ("ppt", "pptx", "beamer", "slide deck"),
    "academic poster": ("latex posters", "poster design"),
    "knowledge graph": ("ontology", "rdf", "neo4j"),
    "knowledge management": ("obsidian", "wiki", "notebook"),
}
LOOKUP = {phrase: group for group in CONCEPTS for phrase in group}
CJK = re.compile(r"[\u3400-\u9fff]")
CHUNKS = re.compile(r"[\u3400-\u9fff]+|[^\u3400-\u9fff]+")
SEPARATORS = re.compile(r"[\W_]+")
ALIASES = sorted(LOOKUP, key=len, reverse=True)
CHINESE = re.compile("|".join(k for k in ALIASES if CJK.search(k)))
ENGLISH = re.compile(r"\b(?:" + "|".join(k for k in ALIASES if " " in k) + r")\b|[^ ]+")
GENERIC = {"skill", "skills", "research", "academic", "scientific", "for", "a", "an", "the",
           "and", "of", "to", "in", "with", "find", "paper", "papers", "科研", "论文", "技能", "学术"}


def normalize(text):
    return SEPARATORS.sub(" ", unicodedata.normalize("NFKC", text).casefold()).strip()


def keywords(text):
    """Preserve multiword concepts and split mixed queries like 'LaTeX画图'."""
    words = []
    for chunk in CHUNKS.findall(text):
        if CJK.match(chunk):
            words.extend(CHINESE.findall(chunk) or [chunk])
        else:
            words.extend(ENGLISH.findall(chunk.strip()))
    specific = [w for w in words if w not in GENERIC]
    return list(dict.fromkeys(specific or words))[:12]


def github_keywords(query: str) -> str:
    """Use compact English terms for Chinese concepts, preserving custom queries."""
    if not CJK.search(query):
        return query
    terms = (LOOKUP.get(word, (word,))[0] for word in keywords(normalize(query)))
    return " ".join(dict.fromkeys(terms))[:150] or query


# Prefer explicit academic subjects to generic references to "research" in
# marketing or software repositories. All packages remain searchable.
ACADEMIC = re.compile(
    r"\b(?:academic|academia|scientific|scientist|scholar(?:ly)?|arxiv|latex|bibtex|"
    r"zotero|pubmed|literature review|peer review|thesis|manuscript|research papers?|"
    r"bioinformatics|machine learning|neuroscience|econometrics|phd)\b|科研|论文|学术|文献")


@lru_cache(maxsize=2048)
def research_rank(meta):
    data = json.loads(meta)
    name = normalize(data["repo"].split("/")[-1])
    # Technical tags overlap with unrelated uses, such as LaTeX resumes.
    # Prefer an explicit research purpose over an incidental topic.
    if ACADEMIC.search(name):
        return 4
    if ACADEMIC.search(normalize(data.get("repoDescription", ""))):
        return 3
    topics = normalize(" ".join(data.get("topics", [])))
    if ACADEMIC.search(topics):
        return 2
    return int(any("research" in field.split() or "研究" in field for field in (name, topics)))


# A full scan of the current public catalog exceeds 11k rows. Keep the
# normalized metadata across successive keystrokes, never the query text.
@lru_cache(maxsize=24576)
def _fields(name, path, category, description):
    return tuple(" " + normalize(value) + " " for value in (name, path, category, description))


@lru_cache(maxsize=512)
def _repo(repo, summary, topics):
    return " " + normalize(repo) + " ", " " + normalize(summary + " " + topics) + " "


class Search:
    def __init__(self, query):
        raw = query.strip().casefold().removeprefix("https://github.com/").rstrip("/").removesuffix(".git")
        self.phrase = normalize(raw)
        self.groups = {}
        # Explicit paths and skill slugs should not expand into unrelated
        # searches for their separate components.
        slug = "/" in raw or (("-" in raw or "_" in raw) and self.phrase not in LOOKUP and not CJK.search(raw))
        words = [self.phrase] if self.phrase and slug and " " not in raw else keywords(self.phrase)
        for word in words:
            aliases = LOOKUP.get(word, (word,))
            terms = dict.fromkeys((word, *aliases, *RELATED.get(aliases[0], ())))
            # Direct text may match a partial skill name. Require whole words
            # for abbreviations and expansions (e.g. thesis vs hypothesis).
            needles = [term if CJK.search(term) or (term == word and len(term) > 2)
                       else " " + term + " " for term in terms]
            self.groups.setdefault(aliases[0], needles)

    def match(self, name, path, category, description, repo, summary, topics):
        title, folder, label, body = _fields(name, path, category, description)
        project, context = _repo(repo, summary, topics)
        fields = ((60, title), (48, folder), (40, project), (32, body), (25, label), (12, context))
        hits = []
        score = 0
        for concept, terms in self.groups.items():
            for weight, text in fields:
                for term in terms:
                    if term in text:
                        word = term.strip()
                        hits.append(word)
                        # Prefer a direct match (or its canonical translation)
                        # over a related tool name in the same field.
                        score += weight + (18 if term == terms[0] else 12 if word == concept else 0)
                        # A mention of "figures" can also mean interpreting a
                        # chart. Rank explicit drawing tools ahead of it.
                        if concept == "scientific figures" and word == "figures":
                            score -= 20
                        if word == title.strip():
                            score += 6
                        break
                else:
                    continue
                break
        # Require both terms in a pair, and a majority of longer requests.
        if len(hits) * 2 <= len(self.groups):
            return 0, []
        # Matching another distinct concept outranks repeating the same one.
        score += len(hits) * 1000
        if self.phrase == title.strip() or self.phrase == project.strip():
            score += 100
        elif self.phrase in title or self.phrase in folder:
            score += 20
        return score, list(dict.fromkeys(hits))

    def score(self, *fields):
        return self.match(*fields)[0]
