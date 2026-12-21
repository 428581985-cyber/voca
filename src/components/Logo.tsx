/** Voca 标志（Voca Wave 透明悬浮版）：无底色，仅保留翡翠青绿折带 V 与右上同心声波弧 */
export default function Logo({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden focusable="false">
      <defs>
        <linearGradient id="voca-v-left" x1="14" y1="18" x2="31" y2="47" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#5ed4b5" />
          <stop offset="1" stopColor="#43ae92" />
        </linearGradient>
        <linearGradient id="voca-v-fold" x1="25" y1="46" x2="37" y2="33" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#1e6856" />
          <stop offset="0.55" stopColor="#35947c" />
          <stop offset="1" stopColor="#53c5a7" />
        </linearGradient>
        <linearGradient id="voca-wave" x1="30" y1="18" x2="51" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#60d5b6" />
          <stop offset="1" stopColor="#3fa88d" />
        </linearGradient>
      </defs>
      <g transform="translate(32 32) scale(1.36) translate(-32.2 -32.2)">
        <path d="M25.2 46.5 L31.8 46.5 L37.6 35.8 L31.6 31.6 Z" fill="url(#voca-v-fold)" />
        <path d="M13.5 18.2 L21.4 18.2 L31.8 46.5 L24.4 46.5 Z" fill="url(#voca-v-left)" />
        <path d="M29.6 30.6 A14.4 14.4 0 0 1 41.2 37.8" stroke="url(#voca-wave)" strokeWidth="5.2" strokeLinecap="butt" />
        <path d="M30.2 20.6 A24.4 24.4 0 0 1 49.8 32.8" stroke="url(#voca-wave)" strokeWidth="5.2" strokeLinecap="butt" />
      </g>
    </svg>
  );
}
