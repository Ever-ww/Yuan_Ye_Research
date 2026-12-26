"""Search names for easyScholar. Only API fields are selectable before a lookup."""

import re


# getPublicationRank, appendix 1: https://www.easyscholar.cc/console/user/open
# Keep short badge labels separate from search synonyms and long form names.
_PUBLICATIONS = {
    "sci": ("JCR", "SCI 分区", "Journal Citation Reports"),
    "sciif": ("IF", "影响因子", "JIF", "Impact Factor"),
    "ccf": ("CCF", "中国计算机学会"),
    "sciUp": ("中科院升级版", "中科院分区升级版", "中科院大类", "CAS"),
    "ssci": ("SSCI", "社会科学引文索引", "SSCI 分区", "JCR"),
    "sciBase": ("中科院基础版", "中科院分区基础版", "CAS"),
    "sciif5": ("五年 IF", "5 年影响因子", "五年影响因子", "IF5", "5-year Impact Factor"),
    "jci": ("JCI", "期刊引文指标", "Journal Citation Indicator"),
    "sciwarn": ("中科院预警", "国际期刊预警名单"),
    "eii": ("EI", "工程索引", "EI 检索", "Engineering Index"),
    "ahci": ("AHCI", "A&HCI", "艺术与人文引文索引"),
    "pku": ("北大核心", "北大中文核心", "中文核心期刊要目总览"),
    "cssci": ("CSSCI", "南大核心", "中文社会科学引文索引"),
    "cscd": ("CSCD", "中国科学引文数据库"),
    "zhongguokejihexin": ("中国科技核心", "科技核心期刊", "CSTPCD"),
    "ajg": ("AJG", "ABS", "学术期刊指南", "Academic Journal Guide"),
    "fms": ("FMS", "管理科学高质量期刊推荐列表"),
    "utd24": ("UTD24", "UT Dallas"),
    "ft50": ("FT50", "金融时报", "Financial Times"),
    "esi": ("ESI 学科分类", "Essential Science Indicators"),
    "sciUpSmall": ("中科院小类", "中科院升级版小类分区", "CAS"),
    "sciUpTop": ("中科院 TOP", "中科院升级版 TOP 期刊", "CAS"),
    "xr": ("新锐分区", "新锐学术", "新锐期刊分区表"),
    "xrWarn": ("新锐预警", "新锐学术预警"),
    "xrTop": ("新锐 TOP", "新锐学术 TOP 分区", "新锐分区 TOP 期刊"),
    "xrSmall": ("新锐小类", "新锐学术小类分区"),
}
_SCHOOLS = {
    "fdu": ("复旦大学", "复旦"), "sjtu": ("上海交通大学", "上海交大", "上交大", "上交"),
    "xmu": ("厦门大学", "厦大"), "ruc": ("中国人民大学", "人大", "中国人大"),
    "swufe": ("西南财经大学", "西财", "西南财大"), "swjtu": ("西南交通大学", "西南交大"),
    "uibe": ("对外经济贸易大学", "外经贸", "贸大", "对外经贸"),
    "xdu": ("西安电子科技大学", "西电"), "sdufe": ("山东财经大学", "山财", "山财大"),
    "nju": ("南京大学", "南大"), "cqu": ("重庆大学", "重大"),
    "hhu": ("河海大学", "河海"), "xju": ("新疆大学", "新大"),
    "cug": ("中国地质大学", "地大", "中国地大"), "scu": ("四川大学", "川大"),
    "cju": ("长江大学", "长大", "Yangtze University"), "zju": ("浙江大学", "浙大"),
    "cufe": ("中央财经大学", "央财", "中财"), "cpu": ("中国药科大学", "中国药大", "药大"),
}
_FIELDS = {**_PUBLICATIONS, **_SCHOOLS}
KNOWN_METRICS = {key: names[0] for key, names in _FIELDS.items()}
_KEY_ALIASES = {key.casefold(): key for key in KNOWN_METRICS}
_KEY_ALIASES["ei"] = "eii"

# Public directory: https://www.easyscholar.cc/document/detail
# These are *search terms*, not provider IDs. Editions and subject lists at one
# institution can have the same abbreviation but different per-dataset UUIDs.
_MARKET_SCHOOLS = {
    "南开大学": ("南开", "NKU"), "清华大学": ("清华", "THU", "TH-CPL", "计算机"),
    "东北财经大学": ("东财", "DUFE"), "华中科技大学": ("华科", "HUST", "经济学院"),
    "上海财经大学": ("上财", "SUFE", "国内期刊", "国际期刊"), "吉林大学": ("吉大", "JLU", "哲学社会科学"),
    "中南大学": ("中南", "CSU"), "暨南大学": ("暨大", "JNU"),
    "中国农业大学": ("中国农大", "中农", "CAU", "经管"),
    "西安交通大学": ("西交大", "西交", "XJTU", "理工", "生物医学", "管理学", "人文社科", "经济", "金融"),
    "西南政法大学": ("西政", "SWUPL"), "华中农业大学": ("华农", "HZAU"),
    "长安大学": ("长安", "CHD"), "江西财经大学": ("江财", "JUFE"),
    "武汉大学": ("武大", "武大核心", "RCCSE", "WHU"), "中国海洋大学": ("中国海大", "OUC"),
    "哈尔滨工业大学": ("哈工大", "HIT", "管理学院", "国际会议"),
    "昆明理工大学": ("昆工", "KUST"), "南京理工大学": ("南理工", "NJUST"),
    "苏州大学": ("苏大", "Soochow"), "中山大学": ("中大", "SYSU"),
    "四川农业大学": ("川农", "SICAU"), "南京邮电大学": ("南邮", "NJUPT"),
    "浙江财经大学": ("浙财", "ZUFE"), "安徽财经大学": ("安财", "AUFE"),
    "上海理工大学": ("上理", "USST"), "南方医科大学": ("南医", "SMU"),
    "安徽大学": ("安大", "AHU"), "哈尔滨工程大学": ("哈工程", "HEU"),
    "广东工业大学": ("广工", "GDUT"), "新疆财经大学": ("新财", "XJUFE"),
    "安徽师范大学": ("安师大", "AHNU"), "浙江理工大学": ("浙理工", "ZSTU"),
    "常州大学": ("常大", "CCZU"), "首都医科大学": ("首医", "首医大", "CCMU", "预警"),
    "南京中医药大学": ("南中医", "NJUCM", "预警"), "徐州医科大学": ("徐医", "XZMU", "预警"),
    "哈尔滨理工大学": ("哈理工", "HRBUST", "黑名单"),
    **{_SCHOOLS[key][0]: (key, *_SCHOOLS[key][1:]) for key in
       ("swjtu", "ruc", "cug", "cpu", "uibe", "zju", "fdu", "cju", "sjtu")},
}
_MARKET_SUBJECTS = {
    "Scopus": (), "ESCI": ("新兴资源引文索引", "JCR"), "ABDC": ("澳大利亚",),
    "AMI 综合评价": ("人文社会科学", "集刊"), "自然指数": ("Nature Index",),
    "SCD": ("科学引文数据库",), "韩国引文索引": ("KCI", "Korean Citation Index"),
    "CSSCI 来源集刊": ("南大核心",), "人文社会科学 A 刊": (), "中国法学核心": ("CLSCI",),
    "国家社科基金": (), "国家自然科学基金委": ("国自然", "管理科学部", "NSFC"),
    "中国计算机学会": ("CCF", "国际学术会议"), "中国自动化学会": ("CAA", "会议", "期刊"),
    "中国人工智能学会": ("CAAI", "会议", "期刊"), "科技期刊卓越行动": (),
    "悉尼期刊排名": (), "中国优秀科普期刊": (), "双一流": ("985", "211"),
    "中科院升级版": ("分区", "TOP"), "新锐分区": ("TOP", "预警", "under review"),
    "国际期刊预警": (), "科睿唯安预警": (), "掠夺性期刊": ("Predatory Reports", "黑名单"),
    "Review 期刊": (), "华西医院": ("HX", "分级"), "湘雅三医院": ("预警",),
    **{topic: ("高质量科技期刊", "分级目录") for topic in (
        "临床医学", "中医药", "材料综合", "机械工程", "生态学", "建筑科学", "地理资源",
        "地球科学", "细胞生物学", "医学影像学", "肿瘤学", "能源电力", "航空航天",
        "心血管病学", "植物科学", "数学", "信息通信", "神经病学", "汽车工程", "煤炭",
        "安全科学", "冶金工程与金属材料", "妇产科学", "公路运输", "消化病学", "内分泌学",
        "材料失效与保护", "眼科学", "呼吸病学", "铁路运输", "儿科学", "有色金属",
        "岩土力学与工程地质", "耳鼻咽喉科学", "整形外科学", "石油天然气", "烧伤外科学",
        "土壤学", "自动化",
    )},
}


def market_suggestions() -> list[dict]:
    return [{"label": label, "school": school, "aliases": list(aliases)}
            for school, group in ((True, _MARKET_SCHOOLS), (False, _MARKET_SUBJECTS))
            for label, aliases in group.items()]


# Match a standalone abbreviation, never substrings such as HIT in "White".
# Use only the institutional name/abbreviation here, not discipline keywords.
_SCHOOL_NAMES = {name: (key, *aliases) for key, (name, *aliases) in _SCHOOLS.items()}
_SCHOOL_NAMES.update(_MARKET_SCHOOLS)
_ABBREVIATIONS = {word.casefold(): name for name, names in _SCHOOL_NAMES.items()
                  for word in names if word.isascii() and word.isalpha() and len(word) >= 3}
_ABBREVIATIONS["th-cpl"] = "清华大学"


def _school_name(label: str):
    name = next((name for name in _SCHOOL_NAMES if name in label), None)
    if name:
        return name
    for part in re.split(r"[\s·（）()【】/]+", label):
        if part.casefold() in _ABBREVIATIONS:
            return _ABBREVIATIONS[part.casefold()]
    return None


def canonical_key(raw: str) -> str:
    """Normalize known spellings such as CPU/cpu only. Unknown IDs keep their case."""
    return _KEY_ALIASES.get(raw.casefold(), raw)


def metric_option(key: str, label: str) -> dict:
    name = None if key in _FIELDS else _school_name(label)
    school = key in _SCHOOLS or name or re.search(r"大学|学院|\b(?:university|college)\b", label, re.I)
    category = "custom" if key.startswith("custom:") else "school" if school else "publication"
    option = {"key": key, "label": label, "category": category}
    if key in _FIELDS:
        option["aliases"] = list(_FIELDS[key][1:])
    elif name:
        option["aliases"] = [name, *_SCHOOL_NAMES[name]]
    if category == "custom" and school:
        option["school"] = True
    return option
