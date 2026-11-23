import React from 'react'

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger'
  /** `field` matches the height of a form input, for buttons placed next to one. */
  size?: 'sm' | 'md' | 'lg' | 'field'
  icon?: React.ReactNode
  iconRight?: React.ReactNode
  loading?: boolean
}

export const Button: React.FC<ButtonProps> = ({
  children,
  variant = 'secondary',
  size = 'md',
  icon,
  iconRight,
  loading = false,
  className = '',
  disabled,
  ...props
}) => {
  const baseClasses =
    'inline-flex items-center justify-center whitespace-nowrap shrink-0 font-extrabold uppercase tracking-[0.04em] rounded-full transition-[background-color,border-color,color,box-shadow,transform] duration-[140ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] enabled:active:translate-x-[3px] enabled:active:translate-y-[3px] enabled:active:shadow-none focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-pw-pink focus-visible:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed select-none'

  // Touch-sized below lg, compact from lg up (design-system/MASTER.md "Buttons").
  const sizeClasses = {
    sm: 'h-[38px] min-w-[38px] lg:h-[32px] lg:min-w-0 px-3.5 lg:px-3 text-[13px] lg:text-[12px] gap-1.5',
    md: 'h-[42px] lg:h-[36px] px-4 text-[14px] lg:text-[12.5px] gap-1.5',
    lg: 'h-[46px] lg:h-[42px] px-5 text-[14px] gap-2',
    field: 'h-[42px] lg:h-[34px] px-3.5 lg:px-3 text-[13px] lg:text-[12px] gap-1.5'
  }

  const stamp = 'border border-line-strong shadow-[3px_3px_0_0_var(--color-line-strong)]'
  const variantClasses = {
    primary: `bg-pw-pink text-pw-ink ${stamp} enabled:hover:bg-pw-pink-shade enabled:hover:text-white`,
    secondary: `bg-subtle text-ink ${stamp} enabled:hover:bg-line`,
    outline: `bg-surface text-ink ${stamp} enabled:hover:bg-pw-pink enabled:hover:text-pw-ink`,
    ghost: 'bg-transparent text-ink border border-transparent enabled:hover:bg-subtle',
    danger: `bg-danger-fill text-white ${stamp} enabled:hover:bg-danger-fill-hover`
  }

  return (
    <button
      className={`${baseClasses} ${sizeClasses[size]} ${variantClasses[variant]} ${className}`}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? (
        <svg className="animate-spin h-3.5 w-3.5 text-current" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
        </svg>
      ) : (
        icon && <span className="shrink-0 flex items-center">{icon}</span>
      )}
      {children && <span>{children}</span>}
      {iconRight && !loading && <span className="shrink-0 flex items-center">{iconRight}</span>}
    </button>
  )
}
