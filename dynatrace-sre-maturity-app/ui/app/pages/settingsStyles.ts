import type React from "react";

// Styles shared by the tabs of the Settings page.
export const muted = "var(--sre-text-secondary, #6F747F)";

export const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "7px 10px",
  fontSize: 13,
  borderRadius: 6,
  border: "1px solid rgba(128,128,128,0.4)",
  background: "var(--sre-surface, transparent)",
  color: "inherit",
  fontFamily: "monospace",
  boxSizing: "border-box",
};

export const buttonStyle = (primary: boolean, disabled = false): React.CSSProperties => ({
  padding: "8px 16px",
  borderRadius: 6,
  fontSize: 13,
  fontWeight: 600,
  cursor: disabled ? "not-allowed" : "pointer",
  opacity: disabled ? 0.5 : 1,
  border: primary ? "none" : "1px solid rgba(128,128,128,0.4)",
  background: primary ? "#1414D3" : "transparent",
  color: primary ? "#fff" : "inherit",
});

export const cardStyle: React.CSSProperties = {
  border: "1px solid var(--sre-border, rgba(128,128,128,0.25))",
  borderRadius: 10,
  padding: 16,
  marginBottom: 16,
};
