// Full-viewport one-screen layout (public-web replacement for the
// Muse shell's OneScreen): the HUD and footer keep their natural
// height, the arena (OneScreen.Fill) takes exactly what remains, and
// nothing scrolls — so every control stays reachable on a phone.

import type { CSSProperties, ReactNode } from "react";

function Fill({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`${className ?? ""} [&>*]:min-h-0 [&>*]:flex-1`}
      style={{
        flex: "1 1 auto",
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
      }}
    >
      {children}
    </div>
  );
}

export function OneScreen({
  children,
  className,
  maxWidth,
}: {
  children: ReactNode;
  className?: string;
  maxWidth?: string;
}) {
  const style: CSSProperties = {
    height: "100dvh",
    width: "100%",
    maxWidth,
    marginInline: "auto",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    paddingTop: "env(safe-area-inset-top)",
    paddingBottom: "env(safe-area-inset-bottom)",
    boxSizing: "border-box",
  };
  return (
    <div className={className} style={style}>
      {children}
    </div>
  );
}

OneScreen.Fill = Fill;
