import { saveFileWithDialog } from './platform/desktop.js'

/** 弹出系统保存对话框并写入文件（取消不算失败） */
export const saveFile = async (name: string, blob: Blob): Promise<void> => {
  await saveFileWithDialog(name, blob)
}
