/** Voca 标志（Voca Wave）：暗夜海蓝底 + 翡翠青绿 V 笔触与两道记忆/声波弧线 */
export default function Logo({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden focusable="false">
      <defs>
        <linearGradient id="voca-bg-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#16243a" />
          <stop offset="1" stopColor="#0b1320" />
        </linearGradient>
        <linearGradient id="voca-v-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#63d4b6" />
          <stop offset="1" stopColor="#3da388" />
        </linearGradient>
      </defs>
      <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="14" fill="url(#voca-bg-g)" stroke="rgba(255,255,255,0.09)" strokeWidth="1.5" />
      <path d="M15.5 18.5 L27 46 L33.5 32" stroke="url(#voca-v-g)" strokeWidth="6.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M35.5 19 C40.8 24.5 40.8 34.8 35.2 41.5" stroke="#4db89c" strokeWidth="5.2" strokeLinecap="round" />
      <path d="M44.5 15.8 C51.6 23.6 51.6 37.6 44.2 46.2" stroke="#7de0c5" strokeWidth="4.4" strokeLinecap="round" opacity="0.82" />
    </svg>
  );
}
