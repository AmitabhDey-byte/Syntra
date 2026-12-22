// Adapted from React Bits Magnet by David Haz (2025).
// https://github.com/DavidHDev/react-bits/tree/c83b5e7e026f003af33ff9ebc3d93afb5c86ad22/src/content/Animations/Magnet
// License: public/assets/react-bits-LICENSE.txt
import React, { useEffect, useRef } from 'react';

/** Micro-interaction for a decorative icon, keeping the link hit target stationary. */
export default function Magnet({ children, padding = 18, strength = 8, maxOffset = 3 }) {
  const ref = useRef(null);
  const inner = useRef(null);

  useEffect(() => {
    const element = ref.current;
    const visual = inner.current;
    if (!element || !visual) return;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const pointer = window.matchMedia('(hover: hover) and (pointer: fine)');
    const reset = () => visual.style.transform = '';
    const move = event => {
      if (preference.matches || !pointer.matches || event.pointerType === 'touch') return reset();
      const rect = element.getBoundingClientRect();
      const dx = event.clientX - (rect.left + rect.width / 2);
      const dy = event.clientY - (rect.top + rect.height / 2);
      if (Math.abs(dx) > rect.width / 2 + padding || Math.abs(dy) > rect.height / 2 + padding) return reset();
      const clamp = value => Math.max(-maxOffset, Math.min(maxOffset, value / strength));
      visual.style.transform = `translate3d(${clamp(dx)}px, ${clamp(dy)}px, 0)`;
    };
    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('blur', reset);
    preference.addEventListener('change', reset);
    document.documentElement.addEventListener('pointerleave', reset);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('blur', reset);
      preference.removeEventListener('change', reset);
      document.documentElement.removeEventListener('pointerleave', reset);
    };
  }, [padding, strength, maxOffset]);

  return <span className="rb-magnet" ref={ref} aria-hidden="true"><span ref={inner}>{children}</span></span>;
}
