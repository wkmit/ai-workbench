import { useEffect, useRef, useState } from 'react'

interface Props {
  html: string
  title: string
  device: 'pc' | 'mobile'
}

const BASE_SIZES = {
  pc: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 }
} as const

export default function PrototypePreview({ html, title, device }: Props): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const base = BASE_SIZES[device]
  const [scale, setScale] = useState(1)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const update = (): void => {
      const styles = window.getComputedStyle(host)
      const paddingX = parseFloat(styles.paddingLeft) + parseFloat(styles.paddingRight)
      const width = Math.max(0, host.clientWidth - paddingX)
      const heightBudget = Math.max(360, window.innerHeight - 260)
      const fitWidth = width > 0 ? width / base.width : 1
      const fitHeight = heightBudget / base.height
      setScale(Math.max(0.2, Math.min(fitWidth, fitHeight, 1)))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(host)
    window.addEventListener('resize', update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [base.width, base.height])

  const width = Math.floor(base.width * scale)
  const height = Math.floor(base.height * scale)

  return (
    <div className={`req-proto-stage ${device}`} ref={hostRef}>
      <div className="req-proto-viewport" style={{ width, height }}>
        <iframe
          title={`${title} 交互原型`}
          srcDoc={html}
          sandbox="allow-scripts"
          style={{
            width: base.width,
            height: base.height,
            transform: `scale(${scale})`,
            transformOrigin: 'top left'
          }}
        />
      </div>
    </div>
  )
}
