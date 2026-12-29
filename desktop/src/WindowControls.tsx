import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

// Replaces the system title bar. Like the native buttons, these stay usable above dialogs and out of the Tab order.
export function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const appWindow = getCurrentWindow();
    const update = () => void appWindow.isMaximized().then(setMaximized);
    update();
    const unlisten = appWindow.onResized(update);
    return () => void unlisten.then(stop => stop());
  }, []);

  const button = (label: string, path: string, onClick: () => void, className?: string) =>
    <button type="button" tabIndex={-1} className={className} aria-label={label} title={label} onMouseDown={event => event.preventDefault()} onClick={onClick}>
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" aria-hidden="true"><path d={path} /></svg>
    </button>;

  return <>
    {/* Keeps the window movable while a dialog covers the page header. */}
    <div className="window-drag" data-tauri-drag-region />
    <div className="window-controls">
      {button("最小化", "M.5 5.5h9", () => void getCurrentWindow().minimize())}
      {button(maximized ? "还原" : "最大化", maximized ? "M.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2" : "M.5.5h9v9h-9z", () => void getCurrentWindow().toggleMaximize())}
      {button("关闭", "M.5.5l9 9M9.5.5l-9 9", () => void getCurrentWindow().close(), "window-close")}
    </div>
  </>;
}
