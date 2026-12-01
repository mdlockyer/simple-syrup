import {
  ApiError as LibApiError,
  DEFAULT_REST_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MS,
  type ApiErrorKind,
  type ModelProvider,
} from '@deepseek-chat/lib-agent'
import { DEFAULT_LOCALE } from '@deepseek-chat/spine/i18n'
import { translate, type TranslationMessage } from '../../kernel/index.js'

export { DEFAULT_REST_TIMEOUT_MS, UPLOAD_TIMEOUT_MS, type ApiErrorKind }

export class ApiError extends LibApiError {
  readonly localMessage?: TranslationMessage

  constructor(kind: ApiErrorKind, message: string | TranslationMessage, status?: number) {
    super(
      kind,
      typeof message === 'string'
        ? message
        : translate(DEFAULT_LOCALE, message.key, message.params),
      status
    )
    this.localMessage = typeof message === 'string' ? undefined : message
  }
}

export const wrapApiError = (error: unknown): never => {
  if (error instanceof ApiError) {
    throw error
  }
  if (error instanceof LibApiError) {
    if (error.timedOut) {
      throw new ApiError('network', { key: 'requestTimedOut' })
    }
    throw new ApiError(error.kind, error.message, error.status)
  }
  throw error
}

/** Wraps a `ModelProvider` so low-level timeout errors surface localized `ApiError` messages. */
export const localizeProvider = (provider: ModelProvider): ModelProvider => {
  const localizedAttachments = new WeakMap<
    NonNullable<ModelProvider['attachments']>,
    NonNullable<ModelProvider['attachments']>
  >()

  const wrapAttachments = (
    attachments: NonNullable<ModelProvider['attachments']>
  ): NonNullable<ModelProvider['attachments']> => {
    const cached = localizedAttachments.get(attachments)
    if (cached) {
      return cached
    }
    const deleteRemote = attachments.delete
    const wrapped: NonNullable<ModelProvider['attachments']> = {
      ...attachments,
      upload: async (file, signal) => {
        try {
          return await attachments.upload(file, signal)
        } catch (error) {
          return wrapApiError(error)
        }
      },
      ...(deleteRemote
        ? {
            delete: async (remoteId) => {
              try {
                await deleteRemote(remoteId)
              } catch (error) {
                wrapApiError(error)
              }
            },
          }
        : {}),
    }
    localizedAttachments.set(attachments, wrapped)
    return wrapped
  }

  return {
    get id() {
      return provider.id
    },
    get label() {
      return provider.label
    },
    get defaultModel() {
      return provider.defaultModel
    },
    get models() {
      return provider.models
    },
    get attachments() {
      const current = provider.attachments
      return current ? wrapAttachments(current) : undefined
    },
    isConfigured: () => provider.isConfigured(),
    modelSpec: (modelId) => provider.modelSpec(modelId),
    classifyError: (error) => provider.classifyError(error),
    streamMessage: async function* (body, signal) {
      try {
        yield* provider.streamMessage(body, signal)
      } catch (error) {
        wrapApiError(error)
      }
    },
  }
}
