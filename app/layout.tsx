import './globals.css';

// This root layout is minimal — locale-specific layout lives in app/[locale]/layout.tsx
export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return children;
}
