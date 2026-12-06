// Motion in the UI. It answers what you do: the accent rail follows you to the page, tab or
// cell you pick; dialogs, toasts and list rows ease in and out; counts roll when they change.
// Nothing moves on its own. With "reduce motion" on in the OS, movement stops and fades stay
// (MotionConfig reducedMotion="user" in App.jsx).
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'

export const EASE = [0.2, 0, 0, 1]
export const QUICK = { duration: 0.16, ease: EASE }
export const RAIL_SPRING = { type: 'spring', stiffness: 560, damping: 44, mass: 0.9 }

// The marker of where you are. Render it only inside the active item: Motion moves the one
// with the same id from the old item to the new one.
export function Rail({ id, className = '' }) {
  return <motion.span layoutId={id} className={`rail ${className}`.trim()} transition={RAIL_SPRING} aria-hidden="true" />
}

// A list row that grows in and collapses out. Use inside <AnimatePresence initial={false}>,
// so rows already there on first render, or kept by a refresh, don't move.
// Overflow is hidden only while it animates, so focus rings aren't clipped.
export function Collapse({ children, ...rest }) {
  return <motion.li
    initial={{ height: 0, opacity: 0, overflow: 'hidden' }}
    animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }}
    exit={{ height: 0, opacity: 0, overflow: 'hidden' }}
    transition={QUICK}
    {...rest}
  >{children}</motion.li>
}

const roll = {
  enter: (direction) => ({ y: `${direction * 70}%`, opacity: 0 }),
  shown: { y: 0, opacity: 1 },
  leave: (direction) => ({ y: `${direction * -70}%`, opacity: 0 }),
}

// A number that rolls when it changes: up when it grows, down when it shrinks.
export function Rolling({ value }) {
  const [previous, setPrevious] = useState(value)
  const [direction, setDirection] = useState(1)
  if (value !== previous) {
    setPrevious(value)
    setDirection(Number(value) >= Number(previous) ? 1 : -1)
  }
  return <span className="rolling">
    <AnimatePresence initial={false} custom={direction}>
      <motion.span key={value} custom={direction} variants={roll} initial="enter" animate="shown" exit="leave" transition={QUICK}>{value}</motion.span>
    </AnimatePresence>
  </span>
}
