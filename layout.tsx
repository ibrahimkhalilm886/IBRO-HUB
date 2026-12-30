import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = { title: 'IBRO Business Hub', description: 'All-in-one business management workspace' };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
