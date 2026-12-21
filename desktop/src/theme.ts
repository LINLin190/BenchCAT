import { createTheme } from "@mui/material/styles";

// Design tokens. styles.css mirrors these as --bc-* variables for plain CSS rules.
export const tokens = {
  ink: "#1B1D21",
  ink2: "#41464E",
  ink3: "#60666F",
  ink4: "#60666F",
  line: "#DEE1E5",
  lineStrong: "#C9CED4",
  lineSoft: "#EBEDF0",
  canvas: "#F3F4F6",
  surface: "#FFFFFF",
  well: "#F7F8FA",
  hover: "#F0F2F5",
  accent: "#005FB8",
  accentHover: "#0A69C4",
  accentPressed: "#004C94",
  accentSoft: "#EAF2FB",
  ok: "#0F7B3E",
  warn: "#905300",
  err: "#C42B1C",
  font: '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
  mono: '"BenchCAT Mono", "Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace',
  shadowPop: "0 8px 24px rgba(16,18,22,.12), 0 1px 3px rgba(16,18,22,.06)",
  shadowDialog: "0 24px 64px rgba(16,18,22,.20), 0 2px 8px rgba(16,18,22,.08)",
};
const t = tokens;
const focusRing = { outline: `2px solid ${t.accent}`, outlineOffset: 2 };

export const theme = createTheme({
  palette: {
    mode: "light",
    primary: { main: t.accent, dark: t.accentPressed, light: t.accentSoft, contrastText: "#FFFFFF" },
    success: { main: t.ok },
    warning: { main: t.warn },
    error: { main: t.err },
    info: { main: t.accent },
    background: { default: t.canvas, paper: t.surface },
    text: { primary: t.ink, secondary: t.ink3, disabled: "#A3A8AF" },
    divider: t.line,
    action: { hover: t.hover, selected: t.accentSoft, disabledBackground: "#F1F2F4", disabled: "#A3A8AF" },
  },
  shape: { borderRadius: 4 },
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
        tooltip: { background: "#26292E", color: "#F5F6F7", fontSize: 12, fontWeight: 400, lineHeight: 1.5, padding: "5px 9px", borderRadius: 4, maxWidth: 360 },
      },
    },
    // Keep auxiliary controls quiet; main EEPROM actions and file selection opt into ripple.
    MuiButtonBase: { defaultProps: { disableRipple: true }, styleOverrides: { root: { "&.Mui-focusVisible": focusRing } } },
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: {
        root: {
          minHeight: 30, padding: "4px 12px", borderRadius: 4, whiteSpace: "nowrap", lineHeight: "20px",
          transition: "background-color 120ms ease-out, border-color 120ms ease-out, color 120ms ease-out",
          "& .MuiButton-startIcon > :nth-of-type(1), & .MuiButton-endIcon > :nth-of-type(1)": { fontSize: 17 },
        },
        sizeSmall: { minHeight: 28, padding: "3px 10px", fontSize: "0.78125rem" },
        startIcon: { marginRight: 6 },
        endIcon: { marginLeft: 4 },
        contained: { "&.Mui-disabled": { background: "#ECEEF1", color: "#A3A8AF" } },
        containedPrimary: { "&:hover": { background: t.accentHover }, "&:active": { background: t.accentPressed } },
        // Neutral secondary buttons; colour is kept for actions that carry a warning or error meaning.
        outlined: { background: t.surface, "&.Mui-disabled": { borderColor: t.lineSoft, color: "#A3A8AF" } },
        outlinedPrimary: { color: t.ink, borderColor: t.lineStrong, "&:hover": { background: t.hover, borderColor: "#B4BAC1" }, "&:active": { background: "#E6E9ED" } },
        outlinedWarning: { borderColor: "#E0C49A", "&:hover": { background: "#FFF7EA", borderColor: t.warn } },
        outlinedError: { borderColor: "#E9B6B0", "&:hover": { background: "#FDF0EE", borderColor: t.err } },
        text: { "&:hover": { background: t.hover } },
        textPrimary: { color: t.ink2 },
      },
    },
    MuiIconButton: {
      styleOverrides: {
        root: { borderRadius: 4, color: t.ink3, "&:hover": { background: t.hover, color: t.ink } },
        sizeSmall: { padding: 5 },
      },
    },
    MuiPaper: { styleOverrides: { root: { backgroundImage: "none" }, outlined: { borderColor: t.line } } },
    MuiCard: { styleOverrides: { root: { border: `1px solid ${t.line}`, borderRadius: 6, boxShadow: "none" } } },
    MuiCardContent: { styleOverrides: { root: { padding: 16, "&:last-child": { paddingBottom: 16 } } } },
    MuiPopover: { styleOverrides: { paper: { border: `1px solid ${t.line}`, borderRadius: 6, boxShadow: t.shadowPop } } },
    MuiMenu: { styleOverrides: { paper: { border: `1px solid ${t.line}`, borderRadius: 6, boxShadow: t.shadowPop }, list: { padding: 4 } } },
    MuiMenuItem: {
      styleOverrides: {
        root: {
          minHeight: 32, fontSize: 13, borderRadius: 3, padding: "5px 10px",
          "&.Mui-selected": { background: t.accentSoft }, "&.Mui-selected:hover": { background: "#DFEBF8" },
        },
      },
    },
    MuiDialog: { styleOverrides: { paper: { borderRadius: 8, boxShadow: t.shadowDialog } } },
    MuiBackdrop: { styleOverrides: { root: { "&:not(.MuiBackdrop-invisible)": { background: "rgba(20,22,26,.32)" } } } },
    MuiDialogTitle: { styleOverrides: { root: { fontSize: 15, fontWeight: 600, lineHeight: 1.5, padding: "16px 20px 10px" } } },
    MuiDialogContent: { styleOverrides: { root: { padding: "8px 20px 16px" }, dividers: { borderColor: t.lineSoft, padding: "14px 20px" } } },
    // Windows-style command footer separates the decision from the content.
    MuiDialogActions: { styleOverrides: { root: { padding: "12px 20px", gap: 8, background: t.well, borderTop: `1px solid ${t.lineSoft}`, "& > :not(style) ~ :not(style)": { marginLeft: 0 } } } },
    MuiTableCell: {
      styleOverrides: {
        // Outer cells use the 16 px card inset so table text lines up with card titles.
        root: { padding: "7px 12px", fontSize: "0.78125rem", borderBottom: `1px solid ${t.lineSoft}`, "&:first-of-type": { paddingLeft: 16 }, "&:last-of-type": { paddingRight: 16 } },
        head: { color: t.ink3, fontWeight: 600, fontSize: 12, background: t.well, borderBottom: `1px solid ${t.line}`, whiteSpace: "nowrap" },
      },
    },
    MuiTableRow: { styleOverrides: { root: { "&.MuiTableRow-hover:hover": { background: t.well } } } },
    MuiChip: {
      styleOverrides: {
        root: { height: 22, borderRadius: 3, fontWeight: 600, fontSize: "0.71875rem" },
        label: { paddingLeft: 7, paddingRight: 7 },
        outlined: { borderColor: t.lineStrong, background: t.surface },
      },
      // Coloured chips use soft fills instead of saturated ones.
      variants: [
        { props: { variant: "outlined", color: "success" }, style: { borderColor: "#9FD0B2", background: "#EEF7F1" } },
        { props: { variant: "outlined", color: "error" }, style: { borderColor: "#EDB3AC", background: "#FDF0EE" } },
        { props: { variant: "outlined", color: "warning" }, style: { borderColor: "#E6C690", background: "#FFF6E6" } },
        { props: { variant: "filled", color: "success" }, style: { background: "#E3F3E9", color: t.ok } },
        { props: { variant: "filled", color: "error" }, style: { background: "#FCE6E3", color: t.err } },
        { props: { variant: "filled", color: "warning" }, style: { background: "#FFF0D6", color: t.warn } },
        { props: { variant: "filled", color: "primary" }, style: { background: t.accentSoft, color: t.accent } },
      ],
    },
    MuiTabs: { styleOverrides: { root: { minHeight: 38 }, flexContainer: { minHeight: 38 }, indicator: { height: 2, background: t.accent } } },
    MuiTab: {
      styleOverrides: {
        root: {
          minHeight: 38, padding: "6px 12px", fontSize: 13, fontWeight: 400, color: t.ink3,
          "&.Mui-selected": { color: t.ink, fontWeight: 600 }, "&:hover": { color: t.ink },
          "& > .MuiTab-icon.MuiTab-icon": { marginRight: 6 },
        },
      },
    },
    MuiInputBase: { styleOverrides: { root: { fontSize: 13, lineHeight: "20px" }, input: { height: 20, "&::placeholder": { color: t.ink4, opacity: 1 } } } },
    MuiOutlinedInput: {
      styleOverrides: {
        root: {
          borderRadius: 4, background: t.surface,
          // A leading icon or prefix brings its own gap, so the input adds none.
          "&.MuiInputBase-adornedStart": { paddingLeft: 10 }, "&.MuiInputBase-adornedStart > input": { paddingLeft: 0 },
          "& .MuiOutlinedInput-notchedOutline": { borderColor: t.lineStrong, padding: "0 4px" },
          "&:hover:not(.Mui-disabled):not(.Mui-focused) .MuiOutlinedInput-notchedOutline": { borderColor: "#A9AFB7" },
          "&.Mui-focused .MuiOutlinedInput-notchedOutline": { borderWidth: 1, borderColor: t.accent, boxShadow: `0 0 0 1px ${t.accent}` },
          "&.Mui-disabled": { background: "#F6F7F8" },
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
    MuiSelect: { styleOverrides: { select: { minHeight: 20, lineHeight: "20px" }, icon: { color: t.ink3 } } },
    MuiAlert: {
      styleOverrides: {
        root: { borderRadius: 4, padding: "4px 14px", fontSize: 12.5, alignItems: "center", border: "1px solid transparent" },
        icon: { padding: "6px 0", marginRight: 10, "& svg": { fontSize: 18 } },
        message: { padding: "6px 0" },
        action: { paddingTop: 0, marginRight: -8 },
        standardInfo: { background: "#EEF4FB", borderColor: "#CFE0F3", color: "#16324F", "& .MuiAlert-icon": { color: t.accent } },
        standardSuccess: { background: "#EEF7F1", borderColor: "#C8E5D3", color: "#123D24", "& .MuiAlert-icon": { color: t.ok } },
        standardWarning: { background: "#FFF7E8", borderColor: "#F0D9AE", color: "#4A3000", "& .MuiAlert-icon": { color: t.warn } },
        standardError: { background: "#FDF1EF", borderColor: "#F2CDC8", color: "#5A140D", "& .MuiAlert-icon": { color: t.err } },
      },
    },
    MuiLinearProgress: { styleOverrides: { root: { height: 3, borderRadius: 2, background: t.lineSoft }, bar: { borderRadius: 2 } } },
    // Windows 11 toggle: outlined track and thumb, accent fill when on.
    MuiSwitch: {
      styleOverrides: {
        root: { width: 40, height: 20, padding: 0, overflow: "visible" },
        switchBase: {
          padding: 0, margin: 4, color: t.ink3, transition: "transform 140ms ease-out",
          "&.Mui-checked": { transform: "translateX(20px)", color: "#FFFFFF" },
          "&.Mui-checked + .MuiSwitch-track": { background: t.accent, borderColor: t.accent, opacity: 1 },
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
    MuiToggleButton: {
      styleOverrides: {
        root: {
          color: t.ink3, borderColor: t.lineStrong, fontWeight: 600, textTransform: "none",
          "&.Mui-selected": { background: "#E8EBEF", color: t.ink }, "&.Mui-selected:hover": { background: "#E1E5EA" },
        },
      },
    },
    MuiAccordion: { styleOverrides: { root: { background: "transparent", boxShadow: "none" } } },
    MuiAccordionSummary: { styleOverrides: { root: { minHeight: 40, "&.Mui-expanded": { minHeight: 40 } }, content: { margin: "8px 0", "&.Mui-expanded": { margin: "8px 0" } } } },
    MuiListItemButton: {
      styleOverrides: {
        root: {
          minHeight: 36, borderRadius: 4,
          "&:hover": { background: t.hover },
          "&.Mui-selected": { background: t.accentSoft }, "&.Mui-selected:hover": { background: "#DFEBF8" },
        },
      },
    },
    MuiLink: { defaultProps: { underline: "hover" }, styleOverrides: { root: { color: t.accent } } },
    MuiDivider: { styleOverrides: { root: { borderColor: t.lineSoft } } },
  },
});
