import type {
  ArchiveAssistantMessage,
  ArchiveCompactionCheckpoint,
  ArchiveCompactionTrigger,
  ArchiveFileAttachment,
  ArchiveReplyStatus,
  ArchiveSession,
  ArchiveTextPart,
  ArchiveThinkingPart,
  ArchiveToolCallPart,
  ArchiveToolResultPart,
  ArchiveUserMessage,
} from '@deepseek-chat/lib-chat-archive-contract'
import type { ToolProgress } from '@deepseek-chat/lib-tools'

export type FileAttachment = ArchiveFileAttachment

export type UserMessage = ArchiveUserMessage

export type ThinkingPart = ArchiveThinkingPart

export type TextPart = ArchiveTextPart

export type ToolCallPart = ArchiveToolCallPart

export type ToolResultPart = ArchiveToolResultPart & {
  progress?: ToolProgress
}

export type ReplyBlock = ThinkingPart | TextPart | ToolCallPart | ToolResultPart

export type ReplyStatus = ArchiveReplyStatus

export type AssistantMessage = Omit<ArchiveAssistantMessage, 'blocks'> & {
  blocks: ReplyBlock[]
}

export type Message = UserMessage | AssistantMessage

export type CompactionTrigger = ArchiveCompactionTrigger

export type CompactionCheckpoint = ArchiveCompactionCheckpoint

export type Session = Omit<ArchiveSession, 'messages'> & {
  messages: Message[]
}

export type SessionSummary = Pick<Session, 'id' | 'title' | 'pinned' | 'createdAt' | 'updatedAt'>

export const toSessionSummary = (session: SessionSummary): SessionSummary => ({
  id: session.id,
  title: session.title,
  ...(session.pinned ? { pinned: true } : {}),
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
})
