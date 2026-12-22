// Adapted from React Bits FadeContent by David Haz (2025).
// https://github.com/DavidHDev/react-bits/tree/c83b5e7e026f003af33ff9ebc3d93afb5c86ad22/src/content/Animations/FadeContent
// License: public/assets/react-bits-LICENSE.txt
import React, { useEffect, useRef, useState } from 'react';

/** One-shot viewport reveal. The semantic element and its existing styles are kept. */
export default function FadeContent({ as: Tag = 'div', children, className = '', ...props }) {
  const ref = useRef(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const element = ref.current;
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (!element || preference.matches || !window.IntersectionObserver) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      setVisible(true);
    }, { threshold: 0, rootMargin: '0px 0px -24px 0px' });
    const reduce = event => {
      if (event.matches) {
        observer.disconnect();
        setVisible(true);
      }
    };
    observer.observe(element);
    preference.addEventListener('change', reduce);
    return () => {
      observer.disconnect();
      preference.removeEventListener('change', reduce);
    };
  }, []);

  return <Tag {...props} ref={ref} className={`${className} rb-fade`} data-revealed={visible ? 'true' : 'false'}>{children}</Tag>;
}
