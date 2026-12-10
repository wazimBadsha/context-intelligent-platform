import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import type { ReactNode } from "react";
import { WorkspaceShell } from "../components/workspace-shell";
import "./globals.css";

export const metadata: Metadata = {
  title: "Context Intelligence | Business Workspace",
  description: "A calm, evidence-led workspace for customer and operational decisions."
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className={`${GeistSans.variable} ${GeistMono.variable}`}><WorkspaceShell>{children}</WorkspaceShell></body>
    </html>
  );
}
