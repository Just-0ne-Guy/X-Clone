"use client";

import { Button } from "../ui/button";
import { useRouter } from "next/navigation";
import { useSignIn } from "@clerk/nextjs";
import { useState } from "react";
import { User, Loader2 } from "lucide-react";
import toast from "react-hot-toast";

const CreateAnAccount = () => {
  const router = useRouter();
  const { isLoaded, signIn, setActive } = useSignIn();
  const [loading, setLoading] = useState(false);

  const handleGuestLogin = async () => {
    if (!isLoaded || loading) return;

    setLoading(true);

    try {
      const response = await fetch("/api/guest", {
        method: "POST",
      });

      const data = await response.json();

      if (response.status === 429 || response.status === 410) {
        toast.error(data.error || "Please try again later.");
        return;
      }

      if (!response.ok || !data.token) {
        throw new Error(data.error || "Guest login failed");
      }

      const result = await signIn.create({
        strategy: "ticket",
        ticket: data.token,
      });

      if (result.status === "complete" && result.createdSessionId) {
        await setActive({
          session: result.createdSessionId,
        });

        toast.success("Welcome, Guest!");
        window.location.assign("/home");
      } else {
        throw new Error("Sign-in incomplete");
      }
    } catch (error) {
      console.error(
        "[GUEST_LOGIN]",
        error instanceof Error ? error.name : "Unknown error",
      );
      toast.error("Unable to sign in as guest.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 w-full">
      <Button
        variant="primary"
        onClick={() => router.push("/sign-in")}
        className="font-extrabold text-sm "
      >
        Create Account
      </Button>

      {(process.env.NODE_ENV === "development" ||
        process.env.NEXT_PUBLIC_GUEST_LOGIN_ENABLED === "true") && (
        <>
          <Button
            variant="outline"
            onClick={handleGuestLogin}
            disabled={loading || !isLoaded}
            className="w-full rounded-full bg-white !text-black hover:bg-gray-200 hover:!text-black font-bold transition-colors"
          >
            {loading ? (
              <Loader2 className="animate-spin" size={18} />
            ) : (
              <User className="mr-2 h-4 w-4" />
            )}

            {loading ? "Signing in..." : "Continue as Guest"}
          </Button>

          <p className="text-xs text-gray-200 text-center">
            Explore without registering. Your browser remembers your guest
            account for 72 hours after guest sign-in.
          </p>
        </>
      )}
    </div>
  );
};

export default CreateAnAccount;
