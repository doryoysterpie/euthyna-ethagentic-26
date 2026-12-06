import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import './style.css'

export const metadata: Metadata = {
  title: 'Euthyna auditor',
  icons: { icon: process.env.NEXT_PUBLIC_BASE_PATH + '/mark.svg' },
}
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
