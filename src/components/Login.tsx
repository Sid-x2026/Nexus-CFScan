import { useState } from 'react';
import { login } from '../api';
import { Layers, Zap, Star, ShieldCheck } from 'lucide-react';

interface LoginProps {
  onLogin: () => void;
}

export function Login({ onLogin }: LoginProps) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState(() => {
    if (sessionStorage.getItem('auth_expired') === 'true') {
      sessionStorage.removeItem('auth_expired');
      return '登录信息已失效，请重新登录';
    }
    return '';
  });
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) {
      setError('请输入密码');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const result = await login(password);
      if (result.success) {
        if (result.token) localStorage.setItem('JWT_SECRET', result.token);
        if (result.apiToken) localStorage.setItem('APITOKEN', result.apiToken);
        localStorage.setItem('auth_token', 'true');
        onLogin();
      } else {
        setError(result.message || '密码错误');
      }
    } catch {
      setError('登录请求失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen w-full flex items-center justify-center p-4">
      <main className="w-full max-w-md">
        <div className="text-center mb-8">
          <img src="/img/logo.svg" alt="Nexus-CFScan" className="w-16 h-16 mx-auto mb-4" />
          <h1 className="text-3xl font-bold tracking-tight">Nexus-CFScan</h1>
          <p className="text-gray-500 dark:text-gray-400 mt-2 text-sm">优选池 · 扫描、评级、裂变，一站完成</p>
        </div>

        <div className="ios-card p-6">
          <h2 className="text-lg font-semibold mb-5 text-center">管理员登录</h2>
          <form onSubmit={handleSubmit} className="space-y-4">
            <input
              type="password"
              value={password}
              autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)}
              className="ios-input"
              placeholder="请输入密码"
            />
            <div className="h-5 flex items-center justify-center">
              {error && <p className="text-ios-red text-sm">{error}</p>}
            </div>
            <button className="ios-btn-primary w-full py-3" type="submit" disabled={loading}>
              {loading ? '登录中…' : '登 录'}
            </button>
          </form>
        </div>

        <div className="grid grid-cols-2 gap-3 mt-6">
          {[
            { icon: <Layers className="w-5 h-5 text-ios-blue" />, title: '优选池', desc: '扫到的好 IP 自动入池' },
            { icon: <Star className="w-5 h-5 text-ios-orange" />, title: '综合评级', desc: '延迟 × 带宽 × 抖动打分' },
            { icon: <Zap className="w-5 h-5 text-ios-yellow" />, title: '自动测试', desc: '探针、延迟、速度顺序跑' },
            { icon: <ShieldCheck className="w-5 h-5 text-ios-green" />, title: '自动黑名单', desc: '扫过的 IP 不再重复扫' },
          ].map((f) => (
            <div key={f.title} className="ios-card p-4 flex flex-col gap-2">
              {f.icon}
              <div>
                <div className="font-semibold text-sm">{f.title}</div>
                <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{f.desc}</div>
              </div>
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
