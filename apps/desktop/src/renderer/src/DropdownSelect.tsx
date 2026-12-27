import { Check, ChevronDown } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

export interface DropdownSelectOption {
  value: string
  label: string
  meta?: string
  disabled?: boolean
}

interface Props {
  value: string
  options: DropdownSelectOption[]
  onChange: (value: string) => void
  ariaLabel: string
  disabled?: boolean
  title?: string
  wide?: boolean
}

/**
 * Compact, accessible dropdown used by the control-center context bar.
 * Replaces the OS blue native popup with a themed menu that matches the
 * workbench card surface, keyboard navigation and selected-state checkmark.
 */
export default function DropdownSelect({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  title,
  wide = false
}: Props): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const selected = options.find((option) => option.value === value)
  const selectedIndex = options.findIndex((option) => option.value === value)

  useEffect(() => {
    if (!open) return
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0)
    const closeOnOutside = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutside, true)
    return () => document.removeEventListener('pointerdown', closeOnOutside, true)
  }, [open, selectedIndex])

  useEffect(() => {
    if (!open) return
    const active = menuRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`)
    active?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex])

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  const choose = (option: DropdownSelectOption | undefined): void => {
    if (!option || option.disabled) return
    onChange(option.value)
    setOpen(false)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0)
        return
      }
      setActiveIndex((current) => {
        const next = event.key === 'ArrowDown' ? current + 1 : current - 1
        return Math.max(0, Math.min(options.length - 1, next))
      })
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (!open) return
      event.preventDefault()
      setActiveIndex(event.key === 'Home' ? 0 : options.length - 1)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      if (!open) return
      event.preventDefault()
      choose(options[activeIndex])
      return
    }
    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault()
        setOpen(false)
      }
      return
    }
    if (event.key === 'Tab') setOpen(false)
  }

  return (
    <div className={`ui-select ${wide ? 'is-wide' : ''} ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''}`} ref={rootRef}>
      <button
        type="button"
        className="ui-select-trigger"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
        disabled={disabled}
        title={title || selected?.label}
        onClick={() => { if (!disabled) setOpen((value) => !value) }}
        onKeyDown={handleKeyDown}
      >
        <span className="ui-select-value">{selected?.label || '请选择'}</span>
        {selected?.meta ? <span className="ui-select-meta">{selected.meta}</span> : null}
        <ChevronDown size={14} strokeWidth={2} className="ui-select-chevron" aria-hidden="true" />
      </button>
      {open ? (
        <div className="ui-select-menu" id={listId} role="listbox" aria-label={ariaLabel} ref={menuRef}>
          {options.map((option, index) => (
            <button
              type="button"
              key={`${option.value}-${index}`}
              id={`${listId}-${index}`}
              data-option-index={index}
              role="option"
              aria-selected={option.value === value}
              className={`ui-select-option ${index === activeIndex ? 'is-active' : ''} ${option.value === value ? 'is-selected' : ''}`}
              disabled={option.disabled}
              onMouseEnter={() => setActiveIndex(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(option)}
            >
              <span className="ui-select-option-label">{option.label}</span>
              {option.meta ? <span className="ui-select-option-meta">{option.meta}</span> : null}
              <span className="ui-select-option-check" aria-hidden="true">
                {option.value === value ? <Check size={13} strokeWidth={2.5} /> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
