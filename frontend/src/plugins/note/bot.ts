import { BookOpenText } from 'lucide'
import { sideBot, type BotCatalog } from '../../shared/side-bot'
import { noteClient } from './client'

export type Catalog = BotCatalog & {
  markdown?: { state: 'connected' | 'unavailable' | 'conflict', hint?: string },
}

export const { watchBot, detectBot, createBot, selectionControls, streaming, plug } =
  sideBot('小记', 'Note', '科研笔记', BookOpenText,
    (path, signal, body) => noteClient(signal).json(path, body))
