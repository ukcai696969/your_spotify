import {
  Home,
  HomeOutlined,
  BarChart,
  BarChartOutlined,
  MusicNote,
  MusicNoteOutlined,
  Album,
  AlbumOutlined,
  Person,
  PersonOutlined,
  Settings,
  SettingsOutlined,
  ExitToApp,
  Share,
  ShareOutlined,
  Speed,
  SpeedOutlined,
  CardGiftcard,
  CardGiftcardOutlined,
  LocalFireDepartment,
  LocalFireDepartmentOutlined,
  Repeat,
  PlayCircle,
  PlayCircleOutlined,
} from "@mui/icons-material";
import { useSelector } from "react-redux";

import { selectAffinityEnabled } from "../../../services/redux/modules/settings/selector";
import { compact } from "../../../services/tools";
import { SiderCategory } from "./types";

export function useLinks() {
  const affinityEnabled = useSelector(selectAffinityEnabled);

  const result: Array<SiderCategory> = compact([
    {
      label: "General",
      items: [
        { label: "Home", link: "/", icon: <HomeOutlined />, iconOn: <Home /> },
        {
          label: "Longest sessions",
          link: "/sessions",
          icon: <SpeedOutlined />,
          iconOn: <Speed />,
        },
        {
          label: "All stats",
          link: "/all",
          icon: <BarChartOutlined />,
          iconOn: <BarChart />,
        },
      ],
    },
    {
      label: "Tops",
      items: [
        {
          label: "Top songs",
          link: "/top/songs",
          icon: <MusicNoteOutlined />,
          iconOn: <MusicNote />,
        },
        {
          label: "Top artists",
          link: "/top/artists",
          icon: <PersonOutlined />,
          iconOn: <Person />,
        },
        {
          label: "Top albums",
          link: "/top/albums",
          icon: <AlbumOutlined />,
          iconOn: <Album />,
        },
      ],
    },
    {
      label: "Cai's extras",
      items: [
        {
          label: "Monthly Wrapped",
          link: "/wrapped",
          icon: <CardGiftcardOutlined />,
          iconOn: <CardGiftcard />,
        },
        {
          label: "Streaks",
          link: "/streaks",
          icon: <LocalFireDepartmentOutlined />,
          iconOn: <LocalFireDepartment />,
        },
        {
          label: "On repeat",
          link: "/on-repeat",
          icon: <Repeat />,
          iconOn: <Repeat />,
        },
        {
          label: "Now playing",
          link: "/now-playing",
          icon: <PlayCircleOutlined />,
          iconOn: <PlayCircle />,
        },
      ],
    },
    affinityEnabled
      ? {
          label: "With people",
          items: [
            {
              label: "Affinity",
              link: "/collaborative/affinity",
              icon: <MusicNoteOutlined />,
              iconOn: <MusicNote />,
              restrict: "guest",
            },
          ],
        }
      : undefined,
    {
      label: "Settings",
      items: [
        {
          label: "Share this page",
          link: "/share",
          icon: <ShareOutlined />,
          iconOn: <Share />,
        },
        {
          label: "Settings",
          link: "/settings/account",
          icon: <SettingsOutlined />,
          iconOn: <Settings />,
        },
        {
          label: "Logout",
          link: "/logout",
          icon: <ExitToApp />,
          iconOn: <ExitToApp />,
        },
      ],
    },
  ]);
  return result;
}
