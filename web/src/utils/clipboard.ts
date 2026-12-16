export async function copyText(text: string, notify: (message: string) => void) {
  try { await navigator.clipboard.writeText(text); notify('已复制') }
  catch { notify('无法访问剪贴板，请手动复制') }
}
