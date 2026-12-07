import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../contexts/AuthContext";

interface TryDemoButtonProps {
  className?: string;
  errorClassName?: string;
  label?: string;
}

/** Signs the visitor into a fresh throwaway account and opens their portfolio. */
export default function TryDemoButton({
  className,
  errorClassName,
  label = "Try the demo",
}: TryDemoButtonProps) {
  const { startDemo } = useAuth();
  const navigate = useNavigate();
  const [isStarting, setIsStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleClick() {
    setError(null);
    setIsStarting(true);
    try {
      await startDemo();
      navigate("/portfolio", { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the demo");
      setIsStarting(false);
    }
  }

  return (
    <>
      <button className={className} type="button" onClick={handleClick} disabled={isStarting}>
        {isStarting ? "Setting up demo…" : label}
      </button>
      {error && (
        <span className={errorClassName} role="alert">
          {error}
        </span>
      )}
    </>
  );
}
