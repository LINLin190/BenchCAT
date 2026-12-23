import type { ReactNode } from "react";
import { createSvgIcon } from "@mui/material/utils";

// Outlines from Lucide (ISC licence, see THIRD_PARTY_NOTICES.md). .line-icon sets the stroke and size; inside another SVG only the attributes size it.
const line = (paths: ReactNode) => <svg className="line-icon" width={18} height={18} viewBox="0 0 24 24" aria-hidden="true">{paths}</svg>;

export const lineIcons = {
  bus: line(<><rect x="16" y="16" width="6" height="6" rx="1" /><rect x="2" y="16" width="6" height="6" rx="1" /><rect x="9" y="2" width="6" height="6" rx="1" /><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3M12 12V8" /></>),
  overview: line(<><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /></>),
  registers: line(<path d="M21 5h-7M10 5H3M21 12h-9M8 12H3M21 19h-5M12 19H3M14 3v4M8 10v4M16 17v4" />),
  eeprom: line(<><rect x="4" y="4" width="16" height="16" rx="2" /><rect x="9" y="9" width="6" height="6" rx="1" /><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2" /></>),
  process: line(<path d="M8 3 4 7l4 4M4 7h16M16 21l4-4-4-4M20 17H4" />),
  coe: line(<path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />),
  scan: line(<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5" />),
  bell: line(<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0" />),
  guide: line(<path d="M12 7v14M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" />),
  settings: line(<><path d="M12.2 2h-.4a2 2 0 0 0-2 2v.2a2 2 0 0 1-1 1.7l-.4.2a2 2 0 0 1-2 0l-.2-.1a2 2 0 0 0-2.7.8l-.2.3a2 2 0 0 0 .7 2.8l.2.1a2 2 0 0 1 1 1.7v.5a2 2 0 0 1-1 1.8l-.2.1a2 2 0 0 0-.7 2.7l.2.4a2 2 0 0 0 2.7.7l.2-.1a2 2 0 0 1 2 0l.4.3a2 2 0 0 1 1 1.7v.2a2 2 0 0 0 2 2h.4a2 2 0 0 0 2-2v-.2a2 2 0 0 1 1-1.7l.4-.3a2 2 0 0 1 2 0l.2.1a2 2 0 0 0 2.7-.7l.2-.4a2 2 0 0 0-.7-2.7l-.2-.1a2 2 0 0 1-1-1.8v-.5a2 2 0 0 1 1-1.7l.2-.1a2 2 0 0 0 .7-2.8l-.2-.3a2 2 0 0 0-2.7-.8l-.2.1a2 2 0 0 1-2 0l-.4-.2a2 2 0 0 1-1-1.7V4a2 2 0 0 0-2-2z" /><circle cx="12" cy="12" r="3" /></>),
  warning: line(<><circle cx="12" cy="12" r="9" /><path d="M12 7v6M12 16.5v.01" /></>),
};

// The same outlines as MUI icons, so fontSize, color and sx work as usual.
const icon = (name: string, paths: ReactNode, fill = "none") =>
  createSvgIcon(<g fill={fill} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths}</g>, name);

const star = <path d="M11.5 2.3a.5.5 0 0 1 1 0l2.3 4.7a2.1 2.1 0 0 0 1.6 1.1l5.1.8a.5.5 0 0 1 .3.9l-3.7 3.6a2.1 2.1 0 0 0-.6 1.9l.9 5.1a.5.5 0 0 1-.8.6l-4.6-2.4a2.1 2.1 0 0 0-2 0L6.4 21a.5.5 0 0 1-.8-.6l.9-5.1a2.1 2.1 0 0 0-.6-1.9L2.2 9.8a.5.5 0 0 1 .3-.9l5.1-.8a2.1 2.1 0 0 0 1.6-1.1z" />;

export const CloseIcon = icon("Close", <path d="M18 6 6 18M6 6l12 12" />);
export const CheckIcon = icon("Check", <path d="M20 6 9 17l-5-5" />);
export const SearchIcon = icon("Search", <><circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" /></>);
export const MoreIcon = icon("More", <path strokeWidth="3" d="M5 12h.01M12 12h.01M19 12h.01" />);
export const ChevronDownIcon = icon("ChevronDown", <path d="m6 9 6 6 6-6" />);
export const ChevronUpIcon = icon("ChevronUp", <path d="m18 15-6-6-6 6" />);
export const ChevronRightIcon = icon("ChevronRight", <path d="m9 18 6-6-6-6" />);
export const ChevronLeftIcon = icon("ChevronLeft", <path d="m15 18-6-6 6-6" />);
export const ArrowUpIcon = icon("ArrowUp", <path d="m5 12 7-7 7 7M12 19V5" />);
export const CopyIcon = icon("Copy", <><rect x="8" y="8" width="14" height="14" rx="2" /><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2" /></>);
export const RefreshIcon = icon("Refresh", <path d="M21 12a9 9 0 1 1-9-9c2.5 0 4.9 1 6.7 2.7L21 8M21 3v5h-5" />);
export const ReplayIcon = icon("Replay", <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5" />);
export const HistoryIcon = icon("History", <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M12 7v5l4 2" />);
export const ListIcon = icon("List", <path d="M3 5h.01M3 12h.01M3 19h.01M8 5h13M8 12h13M8 19h13" />);
export const ListAddIcon = icon("ListAdd", <path d="M16 5H3M11 12H3M16 19H3M18 9v6M21 12h-6" />);
export const ListRemoveIcon = icon("ListRemove", <path d="M16 5H3M11 12H3M16 19H3M21 12h-6" />);
export const StarIcon = icon("Star", star);
export const StarFilledIcon = icon("StarFilled", star, "currentColor");
export const TrashIcon = icon("Trash", <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6" />);
export const EditIcon = icon("Edit", <path d="M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8L2 21.4a.5.5 0 0 0 .6.6L7 20.7a2 2 0 0 0 .8-.5zM15 5l4 4" />);
export const SaveIcon = icon("Save", <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7M7 3v4a1 1 0 0 0 1 1h7" />);
export const DownloadIcon = icon("Download", <path d="M12 15V3M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5" />);
export const FolderOpenIcon = icon("FolderOpen", <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />);
export const FolderInputIcon = icon("FolderInput", <path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.7.9l.8 1.2a2 2 0 0 0 1.7.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H2M2 13h10M9 16l3-3-3-3" />);
export const FileIcon = icon("File", <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7zM14 2v4a2 2 0 0 0 2 2h4M16 13H8M16 17H8" />);
export const BookIcon = icon("Book", lineIcons.guide.props.children);
export const ChipIcon = icon("Chip", lineIcons.eeprom.props.children);
export const PlayIcon = icon("Play", <path d="M6 4.5v15a1 1 0 0 0 1.5.9l12-7.5a1 1 0 0 0 0-1.8l-12-7.5A1 1 0 0 0 6 4.5z" />);
export const PauseIcon = icon("Pause", <path d="M8 5v14M16 5v14" />);
export const ExternalIcon = icon("External", <path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />);
export const FeedbackIcon = icon("Feedback", <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22zM12 8v4M12 16h.01" />);
export const ErrorIcon = icon("Error", <><circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" /></>);
export const InfoIcon = icon("Info", <><circle cx="12" cy="12" r="10" /><path d="M12 16v-4M12 8h.01" /></>);
export const SuccessIcon = icon("Success", <><circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" /></>);
export const WarningIcon = icon("Warning", <path d="m21.7 18-8-14a2 2 0 0 0-3.5 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3M12 9v4M12 17h.01" />);
