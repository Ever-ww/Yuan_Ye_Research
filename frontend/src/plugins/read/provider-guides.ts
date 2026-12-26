import { orcaLinks } from '../../shared/orca'

// Keep the outbound destinations in the client. Never build links from user
// configuration, model names, keys or provider responses.
export interface Guide {
  // Used for the first paint, before the local service has returned any data.
  entry?: [group: 'engine' | 'llm' | 'bots', title: string]
  links: [label: string, href: string][]
  help: string
  key?: string
  appId?: string
  region?: string
  url?: boolean
}

export const guides: Record<string, Guide> = {
  libretranslate: {
    entry: ['engine', 'LibreTranslate'],
    links: [
      ['下载 LibreTranslate', 'https://github.com/LibreTranslate/LibreTranslate/releases'],
      ['部署指南', 'https://docs.libretranslate.com/guides/installation/'],
    ],
    help: '启动服务后填写根地址。只有服务开启身份验证时才需要密钥。',
    url: true, key: 'API Key',
  },
  deepl: {
    entry: ['engine', 'DeepL'],
    links: [
      ['申请 DeepL API', 'https://www.deepl.com/en/developers'],
      ['查看 API Key', 'https://www.deepl.com/en/your-account/keys'],
    ],
    help: '使用 DeepL API 账户的密钥。YY 会自动识别 Free 或 Pro。',
    key: 'API Key',
  },
  google: {
    entry: ['engine', 'Google 翻译'],
    links: [
      ['启用 Cloud Translation API', 'https://console.cloud.google.com/apis/library/translate.googleapis.com'],
      ['创建 API Key', 'https://console.cloud.google.com/apis/credentials'],
    ],
    help: '在同一个 Google Cloud 项目中启用翻译服务并创建密钥，使用 Basic（v2）接口。',
    key: 'API Key',
  },
  microsoft: {
    entry: ['engine', '微软翻译'],
    links: [
      ['创建 Azure 翻译器', 'https://portal.azure.com/#create/Microsoft.CognitiveServices/apitype/TextTranslation'],
      ['查看密钥和区域', 'https://learn.microsoft.com/zh-cn/azure/ai-services/translator/how-to/create-translator-resource'],
    ],
    help: '在「密钥和终结点」中复制密钥。全局资源无需区域，其他资源请填写区域代码。',
    key: 'API Key', region: '例如 eastasia',
  },
  baidu: {
    entry: ['engine', '百度翻译'],
    links: [
      ['开通通用翻译', 'https://fanyi-api.baidu.com/product/11'],
      ['查看 APP ID 和密钥', 'https://fanyi-api.baidu.com/manage/developer'],
    ],
    help: '在百度翻译开放平台的开发者信息中复制以下两项。',
    appId: 'APP ID', key: '密钥',
  },
  tencent: {
    entry: ['engine', '腾讯翻译'],
    links: [
      ['申请 TokenHub API Key', 'https://console.cloud.tencent.com/tokenhub/apikey'],
      ['翻译模型文档', 'https://cloud.tencent.com/document/product/1823/132252'],
    ],
    help: '新用户请选择 TokenHub。已经开通旧版机器翻译的用户可切换到 TMT。',
    key: 'API Key',
  },
  tmt: {
    links: [
      ['查看腾讯云 API 密钥', 'https://console.cloud.tencent.com/cam/capi'],
      ['机器翻译文档', 'https://cloud.tencent.com/document/product/551/'],
    ],
    help: 'TMT 文本翻译仅适用于已开通的账户。新用户请使用 TokenHub。',
    appId: 'SecretId', key: 'SecretKey', region: '例如 ap-guangzhou',
  },
  youdao: {
    entry: ['engine', '有道翻译'],
    links: [
      ['创建有道智云应用', 'https://ai.youdao.com/console/'],
      ['文本翻译文档', 'https://ai.youdao.com/DOCSIRMA/html/trans/api/wbfy/index.html'],
    ],
    help: '给应用添加文本翻译服务，再从应用详情中复制 ID 和密钥。',
    appId: '应用 ID', key: '应用密钥',
  },
  volcengine: {
    entry: ['engine', '火山翻译'],
    links: [
      ['创建访问密钥', 'https://console.volcengine.com/iam/keymanage/'],
      ['获取密钥指南', 'https://docs.volcengine.com/docs/machine-translation/46-get-the-key?lang=zh'],
    ],
    help: '开通火山引擎机器翻译服务，使用具有翻译权限的访问密钥。',
    appId: 'Access Key ID', key: 'Secret Access Key', region: '例如 cn-north-1',
  },
  ollama: {
    entry: ['llm', 'Ollama'],
    links: [
      ['下载 Ollama', 'https://ollama.com/download'],
      ['查看模型库', 'https://ollama.com/library'],
    ],
    help: '启动 Ollama 并下载模型后，点击「检测模型」或直接填写模型名。本机默认无需密钥。',
    url: true, key: 'API Key',
  },
  openai: {
    entry: ['llm', 'OpenAI 兼容'],
    links: [
      ['申请 OpenAI API Key', 'https://platform.openai.com/api-keys'],
      ['接入指南', 'https://developers.openai.com/api/docs/quickstart'],
    ],
    help: '兼容服务请填写供应商的接口根地址及密钥。地址保留版本号，如 /v1，无需添加 /chat/completions。',
    url: true, key: 'API Key',
  },
  claude: {
    entry: ['llm', 'Claude'],
    links: [
      ['申请 Claude API Key', 'https://platform.claude.com/keys/api-keys'],
      ['接入指南', 'https://platform.claude.com/docs/en/get-api-key'],
    ],
    help: '使用 Claude 开发者平台的 API Key，直接调用 Anthropic 服务。',
    key: 'API Key',
  },
  orca: {
    entry: ['bots', 'Orca · 小译'],
    links: orcaLinks,
    help: '小译的推理强度固定为 Low。请在 Orca 中使用支持 Low 的模型。同篇论文沿用对话，更换 Bot、Agent 或模型后会使用独立对话。每个标签单独确认发送。Orca 保留对话记录，模型服务可能计费。',
  },
}
