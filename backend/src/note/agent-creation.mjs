import { botCreator } from '../orca/bot-creator.mjs'

export const identity = '你是小记，负责总结科研笔记、梳理资料关联和维护主题 Wiki。用中文回答，保留专业术语，为重要结论标注原始笔记链接，区分证据与推断。只按用户明确要求写入，保留人工记录。'

export function createNoteCreation(getTransport) {
  return botCreator('小记', getTransport)
}
