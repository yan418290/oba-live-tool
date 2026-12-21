// 【临时调试文件，教程截图用，截图完成后删除】
import { IPC_CHANNELS } from 'shared/ipcChannels'
import { useAccounts } from '@/hooks/useAccounts'
import { useAIChatStore } from '@/hooks/useAIChat'
import { useAIProviderStore } from '@/hooks/useAIProvider'
import { useAutoMessageStore } from '@/hooks/useAutoMessage'
import { useAutoPopUpStore } from '@/hooks/useAutoPopUp'
import { useAutoReplyStore } from '@/hooks/useAutoReply'
import { useAutoReplyConfigStore } from '@/hooks/useAutoReplyConfig'
import { useChromeConfigStore } from '@/hooks/useChromeConfig'
import { useLiveControlStore } from '@/hooks/useLiveControl'

export function setupDevtools() {
  const w = window as unknown as Record<string, unknown>
  w.__dbg = {
    accounts: useAccounts,
    liveControl: useLiveControlStore,
    autoMessage: useAutoMessageStore,
    autoPopUp: useAutoPopUpStore,
    autoReply: useAutoReplyStore,
    autoReplyConfig: useAutoReplyConfigStore,
    aiChat: useAIChatStore,
    aiProvider: useAIProviderStore,
    chromeConfig: useChromeConfigStore,
  }
  window.ipcRenderer.on(IPC_CHANNELS.log, (m) => {
    w.__logHandler = m
  })
  w.__emitLog = (log: unknown) => {
    const h = w.__logHandler as ((log: unknown) => void) | undefined
    if (h) h(log)
  }
}
