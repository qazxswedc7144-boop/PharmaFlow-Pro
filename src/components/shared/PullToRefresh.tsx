import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { RefreshCw, ArrowDown } from 'lucide-react';

export function hasScrolledInnerContainer(
  target: EventTarget | null,
  container: HTMLElement | null,
  winScrollY?: number
): boolean {
  const currentWindowScrollY = winScrollY ?? (typeof window !== 'undefined' ? window.scrollY : 0);
  if (currentWindowScrollY > 5) return true;
  let element = target as unknown as HTMLElement | null;
  while (element && element !== container) {
    if (Number(element.scrollTop || 0) > 5) return true;
    element = element.parentElement;
  }
  return false;
}

export function isViewportPinchZoomed(scale?: number | null): boolean {
  return typeof scale === 'number' && scale > 1.01;
}

export function shouldBlockPullToRefreshForTouch(touchCount: number, scale?: number | null): boolean {
  return touchCount > 1 || isViewportPinchZoomed(scale);
}

export function shouldCancelPullForHorizontalGesture(deltaX: number, deltaY: number): boolean {
  return Math.abs(deltaX) >= Math.abs(deltaY);
}

export function shouldStartPullToRefresh(deltaX: number, deltaY: number): boolean {
  return deltaY > 8 && deltaY > deltaX;
}

interface PullToRefreshProps extends React.HTMLAttributes<HTMLDivElement> {
  onRefresh: () => Promise<void> | void;
  children: React.ReactNode;
  disabled?: boolean;
}

export const PullToRefresh: React.FC<PullToRefreshProps> = ({
  onRefresh,
  children,
  disabled = false,
  className = '',
  ...props
}) => {
  const [pullDistance, setPullDistance] = useState(0);
  const [pullState, setPullState] = useState<'idle' | 'pulling' | 'ready' | 'refreshing'>('idle');
  const containerRef = useRef<HTMLDivElement>(null);
  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const isPullingRef = useRef(false);

  const pullThreshold = 65;
  const maxPullDistance = 110;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || disabled) return;

    const resetPull = () => {
      isPullingRef.current = false;
      setPullDistance(0);
      setPullState('idle');
    };

    const handleTouchStart = (e: TouchEvent) => {
      if (shouldBlockPullToRefreshForTouch(e.touches.length, window.visualViewport?.scale)) {
        resetPull();
        return;
      }

      const touch = e.touches[0];
      if (!touch || pullState === 'refreshing') return;

      if (container.scrollTop <= 5 && !hasScrolledInnerContainer(e.target, container)) {
        startXRef.current = touch.clientX;
        startYRef.current = touch.clientY;
        isPullingRef.current = true;
      } else {
        resetPull();
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (!isPullingRef.current || pullState === 'refreshing') return;

      if (shouldBlockPullToRefreshForTouch(e.touches.length, window.visualViewport?.scale)) {
        resetPull();
        return;
      }

      const touch = e.touches[0];
      if (!touch) {
        resetPull();
        return;
      }

      const deltaX = Math.abs(touch.clientX - startXRef.current);
      const deltaY = touch.clientY - startYRef.current;

      if (
        deltaY <= 0 ||
        shouldCancelPullForHorizontalGesture(deltaX, deltaY) ||
        container.scrollTop > 5 ||
        hasScrolledInnerContainer(e.target, container)
      ) {
        resetPull();
        return;
      }

      if (!shouldStartPullToRefresh(deltaX, deltaY)) return;

      const distance = Math.min(deltaY * 0.4, maxPullDistance);
      setPullDistance(distance);
      setPullState(distance >= pullThreshold ? 'ready' : 'pulling');

      if (e.cancelable) {
        e.preventDefault();
      }
    };

    const handleTouchEnd = async () => {
      if (!isPullingRef.current) return;
      isPullingRef.current = false;

      if (pullDistance >= pullThreshold && pullState !== 'refreshing') {
        setPullState('refreshing');
        setPullDistance(pullThreshold);
        try {
          await onRefresh();
        } catch (e) {
          console.error('[PullToRefresh] refresh handler throwing error:', e);
        } finally {
          setPullDistance(0);
          setPullState('idle');
        }
      } else {
        setPullDistance(0);
        setPullState('idle');
      }
    };

    const handleTouchCancel = () => {
      resetPull();
    };

    container.addEventListener('touchstart', handleTouchStart, { passive: true });
    container.addEventListener('touchmove', handleTouchMove, { passive: false });
    container.addEventListener('touchend', handleTouchEnd, { passive: true });
    container.addEventListener('touchcancel', handleTouchCancel, { passive: true });

    return () => {
      container.removeEventListener('touchstart', handleTouchStart);
      container.removeEventListener('touchmove', handleTouchMove);
      container.removeEventListener('touchend', handleTouchEnd);
      container.removeEventListener('touchcancel', handleTouchCancel);
    };
  }, [disabled, pullState, pullDistance, onRefresh]);

  return (
    <div
      {...props}
      ref={containerRef}
      className={`relative select-none ${className}`}
      style={{
        ...props.style,
        WebkitOverflowScrolling: 'touch',
      }}
    >
      <AnimatePresence>
        {pullDistance > 0 && (
          <motion.div
            initial={{ opacity: 0, scale: 0.8 }}
            animate={{
              opacity: Math.min(pullDistance / pullThreshold, 1),
              scale: 1,
              y: Math.min(pullDistance - 50, 20)
            }}
            exit={{ opacity: 0, scale: 0.8, y: -20 }}
            transition={{ type: 'spring', stiffness: 350, damping: 25 }}
            className="absolute left-0 right-0 top-2 flex justify-center pointer-events-none z-[80]"
          >
            <div className="bg-white/95 dark:bg-gray-800/95 backdrop-blur border border-slate-100 dark:border-gray-700/60 shadow-xl shadow-slate-200/50 dark:shadow-none py-2 px-4 rounded-full flex items-center gap-2.5 text-indigo-600 dark:text-indigo-400">
              {pullState === 'refreshing' ? (
                <RefreshCw size={15} className="animate-spin text-indigo-500 shrink-0" />
              ) : pullState === 'ready' ? (
                <RefreshCw size={15} className="rotate-180 transition-transform duration-200 text-[#1E4D4D] dark:text-emerald-400 shrink-0" />
              ) : (
                <ArrowDown size={15} className="animate-bounce shrink-0" />
              )}
              <span className="text-[11px] font-black font-sans">
                {pullState === 'refreshing' && 'جاري تحديث البيانات...'}
                {pullState === 'ready' && 'أفلت للتحديث الآن'}
                {pullState === 'pulling' && 'اسحب للتحديث...'}
              </span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <div
        className="h-full w-full"
        style={{
          transform: `translateY(${pullState === 'refreshing' ? 15 : Math.max(0, pullDistance - 25)}px)`,
          transition: isPullingRef.current ? 'none' : 'transform 0.3s cubic-bezier(0.16, 1, 0.3, 1)'
        }}
      >
        {children}
      </div>
    </div>
  );
};
