import clsx from "clsx";
import { NavLink } from "react-router-dom";

import s from "./shared.module.css";

const LINKS = [
  { to: "/wrapped", label: "Monthly Wrapped" },
  { to: "/streaks", label: "Streaks" },
  { to: "/on-repeat", label: "On repeat & forgotten" },
  { to: "/now-playing", label: "Now playing" },
];

/**
 * In-page navigation between the fork's feature pages. The app sider lives
 * in components/Layout/Sider/useLinks.tsx (outside this workstream's files);
 * the coordinator should add these routes there too — until then this strip
 * keeps the pages reachable from each other.
 */
export default function FeatureNav() {
  return (
    <nav className={s.nav} aria-label="Feature pages">
      {LINKS.map((link) => (
        <NavLink
          key={link.to}
          to={link.to}
          className={({ isActive }) =>
            clsx(s.navLink, { [s.navLinkActive]: isActive })
          }>
          {link.label}
        </NavLink>
      ))}
    </nav>
  );
}
