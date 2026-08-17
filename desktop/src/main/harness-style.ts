/** Electron-owned presentation overrides for the embedded Harness page. */
export const HARNESS_CUSTOM_CSS = String.raw`
/* Match the labeled New Session control without matching the wordmark shortcut. */
:is(button[aria-label='新建会话'], button[aria-label='New session']):has(> span) {
  height: 46px !important;
  box-sizing: border-box;
  justify-content: flex-start !important;
  gap: 7px !important;
  padding: 0 14px !important;
  margin: 0 -12px 8px !important;
  border: 0 !important;
  border-radius: 0 !important;
  outline: none !important;
  box-shadow: none !important;
  appearance: none !important;
  background: transparent !important;
  font-weight: 400 !important;
}

:is(button[aria-label='新建会话'], button[aria-label='New session']):has(> span):hover {
  background: var(--dsw-alias-interactive-bg-hover, #f1f2f3) !important;
}

:is(button[aria-label='新建会话'], button[aria-label='New session']):has(> span):focus,
:is(button[aria-label='新建会话'], button[aria-label='New session']):has(> span):focus-visible {
  outline: none !important;
  box-shadow: none !important;
}

/* Replace the original New Chat glyph with the target edit glyph. */
:is(button[aria-label='新建会话'], button[aria-label='New session']):has(> span) > svg {
  display: none !important;
}

:is(button[aria-label='新建会话'], button[aria-label='New session']):has(> span)::before {
  content: '';
  flex: none;
  width: 16px;
  height: 16px;
  color: var(--dsw-alias-label-secondary, #555b65);
  background-color: currentColor;
  -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M9.94076 1.34942C10.7047 0.90231 11.6503 0.902415 12.4143 1.34942C12.7061 1.52015 12.9688 1.79118 13.3104 2.13284C13.6521 2.47448 13.9231 2.73721 14.0939 3.02894C14.5408 3.79294 14.5409 4.73856 14.0939 5.50251C13.9231 5.79415 13.652 6.05704 13.3104 6.39861L6.65932 13.0497C6.28068 13.4284 6.00695 13.7108 5.66543 13.9097C5.32391 14.1085 4.94315 14.2074 4.42705 14.3498L3.24394 14.6761C2.77527 14.8054 2.34538 14.9262 2.00131 14.9684C1.65196 15.0112 1.17964 15.0013 0.810764 14.6325C0.441921 14.2637 0.432107 13.7913 0.47486 13.442C0.517035 13.0979 0.6379 12.668 0.767181 12.1993L1.09352 11.0162C1.23588 10.5001 1.33481 10.1193 1.5336 9.77784C1.7325 9.43632 2.0149 9.1626 2.39355 8.78395L9.04466 2.13284C9.38625 1.79126 9.64911 1.52016 9.94076 1.34942ZM15.5427 14.8398H7.55223L8.96707 13.425H15.5427V14.8398ZM3.39382 9.78422C2.965 10.213 2.84244 10.3436 2.75709 10.49C2.67183 10.6366 2.61862 10.8079 2.45733 11.3925L2.13099 12.5756C2.00183 13.0439 1.92194 13.3419 1.88863 13.5536C2.10041 13.5204 2.39872 13.4416 2.86764 13.3123L4.05075 12.9859C4.63544 12.8246 4.80669 12.7715 4.95323 12.6862C5.09968 12.6008 5.23022 12.4783 5.65905 12.0494L10.721 6.98644L8.45577 4.72121L3.39382 9.78422ZM11.7 2.57079C11.3774 2.38198 10.9777 2.38198 10.6551 2.57079C10.5602 2.62647 10.4487 2.72931 10.0449 3.13311L9.45604 3.72094L11.7213 5.98617L12.3102 5.39833C12.7139 4.99457 12.8168 4.88307 12.8725 4.78818C13.0613 4.46561 13.0612 4.06585 12.8725 3.74326C12.8169 3.64827 12.7146 3.53752 12.3102 3.13311C11.9057 2.72863 11.795 2.6264 11.7 2.57079Z' fill='black'/%3E%3C/svg%3E") center / 16px 16px no-repeat;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M9.94076 1.34942C10.7047 0.90231 11.6503 0.902415 12.4143 1.34942C12.7061 1.52015 12.9688 1.79118 13.3104 2.13284C13.6521 2.47448 13.9231 2.73721 14.0939 3.02894C14.5408 3.79294 14.5409 4.73856 14.0939 5.50251C13.9231 5.79415 13.652 6.05704 13.3104 6.39861L6.65932 13.0497C6.28068 13.4284 6.00695 13.7108 5.66543 13.9097C5.32391 14.1085 4.94315 14.2074 4.42705 14.3498L3.24394 14.6761C2.77527 14.8054 2.34538 14.9262 2.00131 14.9684C1.65196 15.0112 1.17964 15.0013 0.810764 14.6325C0.441921 14.2637 0.432107 13.7913 0.47486 13.442C0.517035 13.0979 0.6379 12.668 0.767181 12.1993L1.09352 11.0162C1.23588 10.5001 1.33481 10.1193 1.5336 9.77784C1.7325 9.43632 2.0149 9.1626 2.39355 8.78395L9.04466 2.13284C9.38625 1.79126 9.64911 1.52016 9.94076 1.34942ZM15.5427 14.8398H7.55223L8.96707 13.425H15.5427V14.8398ZM3.39382 9.78422C2.965 10.213 2.84244 10.3436 2.75709 10.49C2.67183 10.6366 2.61862 10.8079 2.45733 11.3925L2.13099 12.5756C2.00183 13.0439 1.92194 13.3419 1.88863 13.5536C2.10041 13.5204 2.39872 13.4416 2.86764 13.3123L4.05075 12.9859C4.63544 12.8246 4.80669 12.7715 4.95323 12.6862C5.09968 12.6008 5.23022 12.4783 5.65905 12.0494L10.721 6.98644L8.45577 4.72121L3.39382 9.78422ZM11.7 2.57079C11.3774 2.38198 10.9777 2.38198 10.6551 2.57079C10.5602 2.62647 10.4487 2.72931 10.0449 3.13311L9.45604 3.72094L11.7213 5.98617L12.3102 5.39833C12.7139 4.99457 12.8168 4.88307 12.8725 4.78818C13.0613 4.46561 13.0612 4.06585 12.8725 3.74326C12.8169 3.64827 12.7146 3.53752 12.3102 3.13311C11.9057 2.72863 11.795 2.6264 11.7 2.57079Z' fill='black'/%3E%3C/svg%3E") center / 16px 16px no-repeat;
}

/* Electron-owned static conversation list appended after the Workspace tree;
   its heading follows the native section-label typography and left edge. */
#deepseek-desktop-recent-menu {
  flex: none;
  margin: 14px 0 6px;
  padding: 0 8px 10px;
  box-sizing: border-box;
  color: var(--dsw-alias-label-primary, #34373d);
}

#deepseek-desktop-recent-title {
  margin: 0 0 0 -4px;
  padding: 0 0 7px;
  color: var(--dsw-alias-label-tertiary, #81858c);
  font-size: 14px;
  font-weight: 400;
  line-height: 20px;
}

.deepseek-desktop-recent-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.deepseek-desktop-recent-item {
  display: block;
  width: 100%;
  height: 32px;
  margin: 0;
  padding: 5px 4px;
  overflow: hidden;
  border: 0;
  border-radius: 7px;
  appearance: none;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.deepseek-desktop-recent-item[hidden] {
  display: none;
}

.deepseek-desktop-recent-item:hover,
.deepseek-desktop-recent-item[aria-current='true'] {
  background: var(--dsw-alias-interactive-bg-hover, #f1f2f3);
}

.deepseek-desktop-recent-overflow {
  display: block;
  width: 100%;
  height: 28px;
  margin: 0;
  padding: 0 4px;
  border: 0;
  border-radius: 8px;
  appearance: none;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #81858c);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.deepseek-desktop-recent-overflow:hover {
  background: transparent;
  color: var(--dsw-alias-label-secondary, #555b65);
}

.deepseek-desktop-recent-item:focus-visible,
.deepseek-desktop-recent-overflow:focus-visible {
  outline: 2px solid var(--dsw-alias-focus-ring, #4d6bfe);
  outline-offset: -2px;
}

[data-sidebar-collapsed] #deepseek-desktop-recent-menu {
  display: none !important;
}
`
