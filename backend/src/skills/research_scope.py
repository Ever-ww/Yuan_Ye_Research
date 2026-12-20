"""Select a research collection or individual research skills of a mixed source.

Kept in sync with the standalone Yuan_Ye_Research_Skills collector. Uses
public metadata only. An owner name or a directory called "research" alone
never qualifies a whole project.
"""
import re
import unicodedata


def _words(text):
    return re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKC", text or "").casefold()).strip()


# The subject and the purpose of the collection both matter. An application
# mentioning "agent skills" or carrying a latex tag is not a research library.
_SUBJECT = re.compile(
    r"\b(?:academi[ac]|scientific|scientists?|scholar(?:ly)?|arxiv|pubmed|zotero|bibtex|"
    r"latex|manuscripts?|thesis|phd|bioinformatics|literature|peer review|papers?|"
    r"(?:ai|ml|medical|clinical|deep|llm|science|quantitative) research|science skills?|"
    r"machine learning|neuroscience|genomics|biomedical|econometrics|statistics)\b|"
    r"科研|学术|文献|论文|同行评审|科学研究|生物信息|统计分析")
_COLLECTION = re.compile(r"\bskills?\b|技能|(?<=[\u3400-\u9fff])skills?")
_MIXED = re.compile(r"\b(?:journalism|marketplace|multipurpose|general purpose|plugin|"
                    r"(?:app|platform|assistant|framework|agent) with|built in skills|includes? skills)\b|"
                    r"技能商店|技能skills商店|技能市场|内置技能")
_OTHER = re.compile(
    r"\b(?:marketing|competitor|market research|user research|social media|youtube|"
    r"lead research|product research|job search|job application|career|resumes?|sales|crypto|seo)\b|"
    r"求职|简历|营销|竞品|市场调研")
_FIXTURE = re.compile(r"(?:^|/)(?:__tests__|tests?|testdata|mocks?|fixtures?|examples?|"
                      r"[^/]*[-_]fixtures?)(?:/|$)", re.I)
# Individual purposes are intentionally narrower than discovery/search terms.
# Generic news, coding, messaging or PDF utilities are not enough by themselves.
_TASK = re.compile(
    r"\b(?:academic|academia|scientific|scholar(?:ly)?|arxiv|pubmed|openalex|semantic scholar|"
    r"crossref|biorxiv|medrxiv|zotero|bib(?:la)?tex|bibliograph(?:y|ies|ic)|citations?|"
    r"latex|overleaf|tikz|pgfplots|thesis|dissertation|manuscripts?|literature|peer review|"
    r"systematic review|meta analysis|research (?:paper|papers|proposal|methods|protocol)|"
    r"papers? (?:review|reader|reading|search|writing|writer|analysis|summary|summarizer|"
    r"reproduction|reproduce|rebuttal|polish|translation|revision|discovery|digest|lookup)|"
    r"(?:read|search|review|write|summarize|analyse|analyze|reproduce|find) papers?|"
    r"experiment(?:al)? design|hypothesis testing|ablation|statistical|statistics|bayesian|"
    r"causal inference|econometrics|data (?:science|analysis|cleaning|visualization)|"
    r"matplotlib|seaborn|ggplot2?|jupyter|pandas|scipy|numpy|scikit learn|sympy|"
    r"bioinformatics|genomics|proteomics|single cell|drug discovery|neuroscience|"
    r"machine learning|deep learning|pytorch|tensorflow|neural networks?|saelens|"
    r"sparse autoencoders?|mechanistic interpretability|model training|evaluating llms|"
    r"knowledge graph|llm wiki)\b|"
    r"科研|学术|文献|论文|同行评审|引文|参考文献|实验设计|复现实验|统计分析|"
    r"数据分析|数据清洗|数据可视化|机器学习|深度学习|知识图谱|生物信息")


def _dedicated(meta, skills):
    name = _words(meta["repo"].rsplit("/", 1)[-1])
    description = _words(meta.get("repoDescription", meta.get("description", "")))
    topics = set(meta.get("topics") or ())
    if _OTHER.search(name) or _MIXED.search(name):
        return False
    if _SUBJECT.search(name) and _COLLECTION.search(name) and not _OTHER.search(description):
        return True
    if _OTHER.search(description) or _MIXED.search(description):
        return False
    if (_SUBJECT.search(name) or _SUBJECT.search(description)) and (
            _COLLECTION.search(name) or _COLLECTION.search(description)):
        return True
    # Broad "research skills" libraries need evidence in their actual members.
    if "research skills" in description or "research skills" in name:
        matches = sum(bool(_TASK.search(_words(item["name"]))) for item in skills)
        if matches >= 3 and matches * 20 >= len(skills):
            return True
    # Require corroborating signals for research tools without "skills" in their names.
    return bool(("research" in topics and re.search(r"\b(?:papers|manuscripts|literature)\b", name))
                or ("research tools" in description and {"academic", "science"} <= topics))


def select_skills(meta, skills, recommended=()):
    """Return the allowed entries without mutating the tree used for downloads."""
    dedicated = _dedicated(meta, skills)
    selected = []
    for item in skills:
        path = item["path"]
        if _FIXTURE.search(path):
            continue
        if dedicated or path in recommended:
            selected.append(item)
            continue
        leaf = path.split("/")[-2] if "/" in path else meta["repo"].split("/")[-1]
        title = _words(leaf + " " + item.get("name", ""))
        if _OTHER.search(title):
            continue
        description = _words(item.get("description"))
        if _TASK.search(title) or (_TASK.search(description) and not _OTHER.search(description)):
            selected.append(item)
    return ("full" if dedicated and len(skills) == len(selected) else "research"), selected
