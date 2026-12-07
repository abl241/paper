import { Link, Outlet, useLocation } from "react-router-dom";
import styles from "./Layout.module.css";
import Header from "./Header";

export default function Layout() {
  const { pathname } = useLocation();
  const isHome = pathname === "/";
  const isLab = pathname.startsWith("/strategy-lab");

  const mainClass = isHome ? styles.mainHome : isLab ? styles.mainLab : styles.main;

  return (
    <div className={styles.layout}>
      <Header />
      <main className={mainClass}>
        <Outlet />
      </main>
      {!isLab && (
        <footer className={styles.footer}>
          <div className={styles.footerInner}>
            <span>Paper trading only. No real orders are placed.</span>
            <nav className={styles.footerLinks} aria-label="Footer">
              <Link to="/health">System status</Link>
              <a href="https://github.com/abl241/paper" target="_blank" rel="noreferrer">
                Source on GitHub
              </a>
            </nav>
          </div>
        </footer>
      )}
    </div>
  );
}
