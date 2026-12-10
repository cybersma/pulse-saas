import { LogIn } from "lucide-react";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ThemeToggle } from "@/components/ui/theme-toggle";

interface LoginScreenProps {
  /** Brand name for the card heading. Defaults to CyberSMA Pulse. */
  brandName?: string;
}

/** CyberSMA workspace SSO entry point. Pulse has no second local login flow. */
export function LoginScreen({ brandName = "CyberSMA Pulse" }: LoginScreenProps) {
  function startSso() {
    window.location.assign("/__pulse_access");
  }

  return (
    <div className="bg-grid flex min-h-screen flex-col items-center justify-center bg-background px-4">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <Card className="w-full max-w-sm">
        <CardHeader className="items-center text-center">
          <Logo name={brandName} className="mb-2" />
          <CardTitle className="text-lg">Đăng nhập</CardTitle>
          <CardDescription>Đăng nhập bằng tài khoản CyberSMA trong workspace.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button type="button" className="w-full" onClick={startSso}>
            <LogIn className="size-4" />
            Đăng nhập bằng CyberSMA
          </Button>
          <p className="mt-3 text-center text-xs text-muted-foreground">
            Quyền truy cập được kiểm tra theo workspace và license Pulse.
          </p>
        </CardContent>
      </Card>
      <p className="mt-6 text-xs text-muted-foreground">CyberSMA Pulse · Website Monitoring</p>
    </div>
  );
}
