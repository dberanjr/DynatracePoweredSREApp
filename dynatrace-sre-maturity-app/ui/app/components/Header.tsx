import React from "react";
import { Link, useLocation } from "react-router-dom";
import { getAppName } from "@dynatrace-sdk/app-environment";

const navItems = [
  { to: "/", label: "Home" },
  { to: "/scorecards", label: "Scorecards" },
  { to: "/portfolio", label: "Portfolio" },
  { to: "/upstream-downstream", label: "Dependencies" },
  { to: "/definitions", label: "Definitions" },
  { to: "/coverage", label: "Coverage" },
  { to: "/readiness", label: "Readiness" },
  { to: "/lookups", label: "Lookups" },
  { to: "/settings", label: "Settings" },
  { to: "/about", label: "About" },
];

export const Header = () => {
  const location = useLocation();
  const currentPath = location.pathname.replace(/\/+$/, "") || "/";

  return (
    <nav style={{
      display: "flex",
      alignItems: "center",
      gap: 2,
      overflowX: "auto",
      whiteSpace: "nowrap",
      scrollbarWidth: "none",
      msOverflowStyle: "none",
      flexShrink: 0,
    }}>
      <style>{`nav::-webkit-scrollbar { display: none; }`}</style>
      <Link
        to="/"
        style={{
          fontSize: 14,
          fontWeight: 800,
          color: "var(--sre-text-primary, #1A2440)",
          textDecoration: "none",
          padding: "6px 12px 6px 0",
          marginRight: 4,
          flexShrink: 0,
        }}
      >
        {getAppName()}
      </Link>
      {navItems.map((item) => {
        const isActive = item.to === "/"
          ? currentPath === "/" || currentPath === ""
          : currentPath.startsWith(item.to);

        return (
          <Link
            key={item.to}
            to={item.to}
            style={{
              fontSize: 13,
              fontWeight: isActive ? 700 : 500,
              color: isActive ? "var(--nav-active, #1414D3)" : "var(--sre-text-secondary, #6F747F)",
              textDecoration: "none",
              padding: "6px 10px",
              borderBottom: isActive ? "3px solid var(--lv1, #3BACF0)" : "3px solid transparent",
              borderRadius: "4px 4px 0 0",
              background: isActive ? "var(--nav-active-bg, rgba(20,20,211,0.04))" : "transparent",
              transition: "all 0.2s",
              flexShrink: 0,
            }}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
};
