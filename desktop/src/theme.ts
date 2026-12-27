import { createElement } from "react";
import { Fade } from "@mui/material";
import { createTheme } from "@mui/material/styles";
import { ChevronDownIcon, ErrorIcon, InfoIcon, SuccessIcon, WarningIcon } from "./lineIcons";

// Design tokens. styles.css mirrors these as --bc-* variables for plain CSS rules.
export const tokens = {
  ink: "#1A1B1E",
  ink2: "#3C3F45",
  ink3: "#666A70",
  ink4: "#7B7F86",
  line: "#E8E7E5",
  lineStrong: "#D6D5D2",
  lineSoft: "#F1F0EE",
  canvas: "#FCFCFB",
  surface: "#FFFFFF",
  well: "#F8F7F6",
  hover: "#F5F4F2",
  pressed: "#EBEAE8",
  selected: "#F2F1EF",
  track: "#EFEEEC",
  // Main buttons and checked controls; the accent is for links and focus.
  action: "#1C1D20",
  actionHover: "#34363B",
  actionPressed: "#0E0F11",
  accent: "#005FB8",
  accentPressed: "#004C94",
  ok: "#3B6B52",
  warn: "#905300",
  err: "#C42B1C",
  font: '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
  mono: '"BenchCAT Mono", "Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace',
  shadowPop: "0 8px 24px rgba(16,18,22,.12), 0 1px 3px rgba(16,18,22,.06)",
  shadowDialog: "0 24px 64px rgba(16,18,22,.20), 0 2px 8px rgba(16,18,22,.08)",
};
const t = tokens;
const segment = { background: t.surface, boxShadow: "0 0 0 1px rgba(16,18,22,.08), 0 1px 2px rgba(16,18,22,.10)" };
const focusRing = { outline: `2px solid ${t.accent}`, outlineOffset: 2 };

export const theme = createTheme({
  palette: {
    mode: "light",
    primary: { main: t.accent, dark: t.accentPressed, light: t.lineStrong, contrastText: "#FFFFFF" },
    success: { main: t.ok },
    warning: { main: t.warn },
    error: { main: t.err },
    info: { main: t.accent },
    background: { default: t.canvas, paper: t.surface },
    text: { primary: t.ink, secondary: t.ink3, disabled: "#A9ACB1" },
    divider: t.line,
    action: { hover: t.hover, selected: t.selected, disabledBackground: t.track, disabled: "#A9ACB1" },
  },
  shape: { borderRadius: 8 },
  typography: {
    fontFamily: t.font,
    h4: { fontWeight: 600, fontSize: "1.25rem", lineHeight: 1.4 },
    h5: { fontWeight: 600, fontSize: "1rem", lineHeight: 1.5 },
    h6: { fontWeight: 600, fontSize: "0.875rem", lineHeight: 1.5 },
    subtitle1: { fontWeight: 600, fontSize: "0.8125rem" },
    body1: { fontSize: "0.875rem", lineHeight: 1.55 },
    body2: { fontSize: "0.8125rem", lineHeight: 1.5 },
    caption: { fontSize: "0.75rem", lineHeight: 1.5 },
    overline: { fontSize: "0.6875rem", fontWeight: 600, lineHeight: 1.6, letterSpacing: "0.02em", textTransform: "none" },
    button: { textTransform: "none", fontWeight: 600, fontSize: "0.8125rem", letterSpacing: 0 },
  },
  // "ease" starts softly and settles slowly; both ways of a pair use it.
  // A closing dialog or menu still blocks clicks, so it leaves a little faster.
  transitions: { easing: { easeInOut: "ease" }, duration: { enteringScreen: 200, leavingScreen: 160 } },
  components: {
    MuiCssBaseline: {
      styleOverrides: {
        body: { fontSize: "0.8125rem", color: t.ink, WebkitFontSmoothing: "auto" },
        "::selection": { background: "#CCE0F5" },
      },
    },
    // Require a deliberate hover, including when moving between nearby controls.
    MuiTooltip: {
      defaultProps: { enterDelay: 450, enterNextDelay: 450 },
      styleOverrides: {
        tooltip: { background: "#26292E", color: "#F5F6F7", fontSize: 12, fontWeight: 400, lineHeight: 1.5, padding: "5px 9px", borderRadius: 6, maxWidth: 360 },
      },
    },
    // Keep auxiliary controls quiet; main EEPROM actions and file selection opt into ripple.
    MuiButtonBase: { defaultProps: { disableRipple: true }, styleOverrides: { root: { "&.Mui-focusVisible": focusRing } } },
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: {
        root: {
          minHeight: 30, padding: "4px 12px", borderRadius: 8, whiteSpace: "nowrap", lineHeight: "20px",
          transition: "background-color 120ms ease-out, border-color 120ms ease-out, color 120ms ease-out",
          "& .MuiButton-startIcon > :nth-of-type(1), & .MuiButton-endIcon > :nth-of-type(1)": { fontSize: 17 },
        },
        sizeSmall: { minHeight: 28, padding: "3px 10px", fontSize: "0.78125rem" },
        startIcon: { marginRight: 6 },
        endIcon: { marginLeft: 4 },
        contained: { "&.Mui-disabled": { background: t.track, color: "#A9ACB1" } },
        containedPrimary: { background: t.action, "&:hover": { background: t.actionHover }, "&:active": { background: t.actionPressed } },
        // Neutral secondary buttons; colour is kept for actions that carry a warning or error meaning.
        outlined: { background: t.surface, boxShadow: "0 1px 1px rgba(26,27,30,.04)", "&.Mui-disabled": { boxShadow: "none", borderColor: t.line, color: "#A9ACB1" } },
        outlinedPrimary: { color: t.ink, borderColor: t.lineStrong, '&[aria-pressed="true"]': { background: t.selected, borderColor: t.action }, "&:hover": { background: t.hover, borderColor: "#BDBDB7" }, "&:active": { background: t.pressed } },
        outlinedWarning: { borderColor: "#E0C49A", "&:hover": { background: "#FFF7EA", borderColor: t.warn } },
        outlinedError: { borderColor: "#E9B6B0", "&:hover": { background: "#FDF0EE", borderColor: t.err } },
        text: { "&:hover": { background: t.hover } },
        textPrimary: { color: t.ink2 },
      },
    },
    MuiIconButton: {
      styleOverrides: {
        root: { borderRadius: 8, color: t.ink3, "&:hover": { background: t.hover, color: t.ink } },
        sizeSmall: { padding: 5 },
      },
    },
    MuiPaper: { styleOverrides: { root: { backgroundImage: "none" }, outlined: { borderColor: t.line } } },
    MuiCard: { styleOverrides: { root: { border: `1px solid ${t.line}`, borderRadius: 12, boxShadow: "0 1px 2px rgba(26,27,30,.03)" } } },
    MuiCardContent: { styleOverrides: { root: { padding: 16, "&:last-child": { paddingBottom: 16 } } } },
    // Menus and popovers fade; the default grows them from 75% and stretches their text.
    MuiPopover: { defaultProps: { slots: { transition: Fade } }, styleOverrides: { paper: { border: `1px solid ${t.line}`, borderRadius: 10, boxShadow: t.shadowPop } } },
    MuiMenu: { styleOverrides: { paper: { border: `1px solid ${t.line}`, borderRadius: 10, boxShadow: t.shadowPop }, list: { padding: 4 } } },
    MuiMenuItem: {
      styleOverrides: {
        root: {
          minHeight: 32, fontSize: 13, borderRadius: 6, padding: "5px 10px",
          "&.Mui-selected": { background: t.selected }, "&.Mui-selected:hover": { background: t.pressed },
        },
      },
    },
    MuiDialog: { styleOverrides: { paper: { borderRadius: 12, boxShadow: t.shadowDialog } } },
    MuiBackdrop: { styleOverrides: { root: { "&:not(.MuiBackdrop-invisible)": { background: "rgba(20,22,26,.32)" } } } },
    MuiDialogTitle: { styleOverrides: { root: { fontSize: 15, fontWeight: 600, lineHeight: 1.5, padding: "16px 20px 10px" } } },
    MuiDialogContent: { styleOverrides: { root: { padding: "8px 20px 16px" }, dividers: { borderColor: t.lineSoft, padding: "14px 20px" } } },
    // Windows-style command footer separates the decision from the content.
    MuiDialogActions: { styleOverrides: { root: { padding: "12px 20px", gap: 8, background: t.well, borderTop: `1px solid ${t.lineSoft}`, "& > :not(style) ~ :not(style)": { marginLeft: 0 } } } },
    MuiTableCell: {
      styleOverrides: {
        // Outer cells use the 16 px card inset so table text lines up with card titles.
        root: { padding: "7px 12px", fontSize: "0.78125rem", borderBottom: `1px solid ${t.lineSoft}`, "&:first-of-type": { paddingLeft: 16 }, "&:last-of-type": { paddingRight: 16 } },
        head: { color: t.ink3, fontWeight: 400, fontSize: 12, background: t.surface, borderBottom: `1px solid ${t.line}`, whiteSpace: "nowrap" },
      },
    },
    MuiTableRow: { styleOverrides: { root: { "&.MuiTableRow-hover:hover": { background: t.well } } } },
    MuiChip: {
      styleOverrides: {
        root: { height: 22, borderRadius: 6, fontWeight: 600, fontSize: "0.71875rem" },
        label: { paddingLeft: 7, paddingRight: 7 },
        outlined: { borderColor: t.lineStrong, background: t.surface },
      },
      // Coloured chips use soft fills instead of saturated ones.
      variants: [
        { props: { variant: "outlined", color: "success" }, style: { borderColor: "#CFE0D6", background: "#F3F8F5" } },
        { props: { variant: "outlined", color: "error" }, style: { borderColor: "#EDB3AC", background: "#FDF0EE" } },
        { props: { variant: "outlined", color: "warning" }, style: { borderColor: "#E6C690", background: "#FFF6E6" } },
        { props: { variant: "filled", color: "success" }, style: { background: "#E9F1EC", color: t.ok } },
        { props: { variant: "filled", color: "error" }, style: { background: "#FCE6E3", color: t.err } },
        { props: { variant: "filled", color: "warning" }, style: { background: "#FFF0D6", color: t.warn } },
        { props: { variant: "filled", color: "primary" }, style: { background: t.track, color: t.ink } },
      ],
    },
    // Tabs and toggle groups are one control: a white block, 3px inside a recessed track.
    MuiTabs: {
      styleOverrides: {
        root: { minHeight: 30, height: 30, padding: 3, borderRadius: 8, background: t.track },
        flexContainer: { minHeight: 24 },
        indicator: { bottom: 0, height: 24, borderRadius: 6, transition: "left 200ms ease, width 200ms ease", pointerEvents: "none", ...segment },
      },
    },
    MuiTab: {
      styleOverrides: {
        root: {
          zIndex: 1, minWidth: 0, minHeight: 24, padding: "2px 10px", borderRadius: 6, fontSize: 12, fontWeight: 400, color: t.ink3, transition: "color 160ms ease-out",
          "&.Mui-selected": { color: t.ink, fontWeight: 600 }, "&:hover": { color: t.ink }, "&.Mui-focusVisible": { outlineOffset: -2 },
          "& > .MuiTab-icon.MuiTab-icon": { marginRight: 6 },
        },
      },
    },
    MuiInputBase: { styleOverrides: { root: { fontSize: 13, lineHeight: "20px" }, input: { height: 20, "&::placeholder": { color: t.ink4, opacity: 1 } } } },
    MuiOutlinedInput: {
      styleOverrides: {
        root: {
          borderRadius: 8, background: t.surface,
          // A leading icon or prefix brings its own gap, so the input adds none.
          "&.MuiInputBase-adornedStart": { paddingLeft: 10 }, "&.MuiInputBase-adornedStart > input": { paddingLeft: 0 },
          "& .MuiOutlinedInput-notchedOutline": { borderColor: t.lineStrong, padding: "0 4px" },
          "&:hover:not(.Mui-disabled):not(.Mui-focused) .MuiOutlinedInput-notchedOutline": { borderColor: "#B4B4AE" },
          "&.Mui-focused:not(.Mui-error) .MuiOutlinedInput-notchedOutline": { borderWidth: 1, borderColor: t.accent, boxShadow: `0 0 0 1px ${t.accent}` },
          "&.Mui-focused.Mui-error .MuiOutlinedInput-notchedOutline": { borderWidth: 1, borderColor: t.err, boxShadow: `0 0 0 1px ${t.err}` },
          "&.Mui-disabled": { background: t.well },
          "&.Mui-disabled .MuiOutlinedInput-notchedOutline": { borderColor: t.lineSoft },
        },
        input: { padding: "8px 12px" },
        sizeSmall: { height: 30 },
        inputSizeSmall: { padding: "5px 10px" },
        // Multiline fields pad the root instead of the textarea, so one line is as tall as a single-line field.
        multiline: { height: "auto", padding: "5px 10px" },
        inputMultiline: { padding: 0 },
      },
    },
    MuiInputAdornment: { styleOverrides: { root: { "& .MuiTypography-root": { fontSize: 12.5 } } } },
    MuiInputLabel: { styleOverrides: { root: { fontSize: 13 }, sizeSmall: { fontSize: 12.5, lineHeight: "20px", "&.MuiInputLabel-outlined": { transform: "translate(10px, 5px) scale(1)" }, "&.MuiInputLabel-outlined.MuiInputLabel-shrink": { transform: "translate(10px, -9px) scale(0.75)" } } } },
    MuiFormHelperText: { styleOverrides: { root: { fontSize: 11.5, marginLeft: 0, marginRight: 0 } } },
    MuiSelect: { defaultProps: { IconComponent: ChevronDownIcon }, styleOverrides: { select: { minHeight: 20, lineHeight: "20px" }, icon: { top: "calc(50% - 9px)", fontSize: 18, color: t.ink3 } } },
    MuiAlert: {
      defaultProps: { iconMapping: { error: createElement(ErrorIcon), warning: createElement(WarningIcon), success: createElement(SuccessIcon), info: createElement(InfoIcon) } },
      styleOverrides: {
        root: { borderRadius: 10, padding: "4px 14px", fontSize: 12.5, alignItems: "center", border: "1px solid transparent" },
        icon: { padding: "6px 0", marginRight: 10, "& svg": { fontSize: 18 } },
        message: { padding: "6px 0" },
        action: { paddingTop: 0, marginRight: -8 },
        standardInfo: { background: "#EEF4FB", borderColor: "#CFE0F3", color: "#16324F", "& .MuiAlert-icon": { color: t.accent } },
        standardSuccess: { background: t.surface, borderColor: t.line, color: t.ink, "& .MuiAlert-icon": { color: t.ok } },
        standardWarning: { background: "#FFF7E8", borderColor: "#F0D9AE", color: "#4A3000", "& .MuiAlert-icon": { color: t.warn } },
        standardError: { background: "#FDF1EF", borderColor: "#F2CDC8", color: "#5A140D", "& .MuiAlert-icon": { color: t.err } },
      },
    },
    MuiCircularProgress: { defaultProps: { color: "inherit" } },
    MuiLinearProgress: { styleOverrides: { root: { height: 3, borderRadius: 2, background: t.track }, bar: ({ ownerState }) => ({ borderRadius: 2, transition: "transform 120ms linear", ...(ownerState.color === "primary" && { backgroundColor: t.action }) }) } },
    // Windows 11 toggle: outlined track and thumb, solid fill when on.
    MuiSwitch: {
      styleOverrides: {
        root: { width: 40, height: 20, padding: 0, overflow: "visible" },
        switchBase: {
          padding: 0, margin: 4, color: t.ink3, transition: "transform 140ms ease-out",
          "&.Mui-checked": { transform: "translateX(20px)", color: "#FFFFFF" },
          "&.Mui-checked + .MuiSwitch-track": { background: t.action, borderColor: t.action, opacity: 1 },
          "&.Mui-disabled + .MuiSwitch-track": { opacity: 0.45 },
          "&.Mui-disabled .MuiSwitch-thumb": { opacity: 0.6 },
          "&.Mui-focusVisible + .MuiSwitch-track": focusRing,
        },
        thumb: { width: 12, height: 12, boxShadow: "none" },
        track: { borderRadius: 10, border: `1px solid ${t.ink3}`, background: t.surface, opacity: 1, boxSizing: "border-box" },
        sizeSmall: {
          width: 32, height: 16,
          "& .MuiSwitch-switchBase": { margin: 3, padding: 0 }, "& .MuiSwitch-switchBase.Mui-checked": { transform: "translateX(16px)" },
          "& .MuiSwitch-thumb": { width: 10, height: 10 },
        },
      },
    },
    MuiToggleButtonGroup: {
      styleOverrides: {
        root: { height: 30, padding: 3, borderRadius: 8, background: t.track },
        grouped: {
          "&.MuiToggleButton-root": { height: 24, minWidth: 44, margin: 0, padding: "0 10px", border: 0, borderRadius: 6, background: "transparent" },
          "&.MuiToggleButton-root.Mui-selected": segment,
        },
      },
    },
    // On its own a toggle looks like an outlined button, pressed or not.
    MuiToggleButton: {
      styleOverrides: {
        root: {
          padding: "3px 10px", color: t.ink3, background: t.surface, borderColor: t.lineStrong, fontSize: 12, fontWeight: 600, textTransform: "none", "&:hover": { background: t.hover },
          "&.Mui-selected, &.Mui-selected:hover": { background: t.selected, borderColor: t.action, color: t.ink },
        },
      },
    },
    // The content fades at the pace of the height in both directions, so no empty box is left closing.
    MuiCollapse: {
      defaultProps: { timeout: 240 },
      styleOverrides: { wrapper: ({ ownerState }) => ({ opacity: ownerState.state === "entering" || ownerState.state === "entered" ? 1 : 0, transition: "opacity 240ms ease" }) },
    },
    MuiAccordion: { styleOverrides: { root: { background: "transparent", boxShadow: "none" } } },
    MuiAccordionSummary: { styleOverrides: { root: { minHeight: 40, "&.Mui-expanded": { minHeight: 40 } }, content: { margin: "8px 0", "&.Mui-expanded": { margin: "8px 0" } } } },
    MuiListItemButton: {
      styleOverrides: {
        root: {
          minHeight: 36, borderRadius: 8,
          "&:hover": { background: t.hover },
          "&.Mui-selected": { background: t.selected }, "&.Mui-selected:hover": { background: t.pressed },
          // Lists scroll, so the focus ring stays inside the row instead of being cut off.
          "&.Mui-focusVisible": { outlineOffset: -2, background: t.hover }, "&.Mui-selected.Mui-focusVisible": { background: t.pressed },
        },
      },
    },
    MuiLink: { defaultProps: { underline: "hover" }, styleOverrides: { root: { color: t.accent } } },
    MuiDivider: { styleOverrides: { root: { borderColor: t.lineSoft } } },
  },
});
