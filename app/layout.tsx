import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = { title: 'ClipMaster AI Studio', description: 'AI video highlights and short-form clip studio' };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="ru"><body>{children}</body></html>; }
