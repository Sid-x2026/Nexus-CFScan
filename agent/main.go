// nexus-cfscan-agent — local scanning backend for the Nexus-CFScan frontend.
//
// Stdlib-only Go service. Listens on 127.0.0.1:13335 (falls back to
// 13336..13344 if occupied) and implements the REST contract the
// frontend (~/workspace/cf/src/utils/localAgent.ts) expects:
//
//	GET  /status            -> service status / current task
//	POST /scan              -> start an async scan (409 if one is running)
//	GET  /progress?since=N  -> incremental qualified results
//	POST /stop              -> cancel the running scan
//
// Scanning rules are NOT hard-coded here: every scan takes its
// thresholds from the POST /scan payload sent by the frontend
// (latencyLimit, lossLimit, rounds, jitter, coloFilter, topN, ...).
// Only qualified results are returned; v1 does no download speed
// test (speedUrl is accepted and ignored, speedMbps is omitted).
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	version     = "0.3.3" // 0.3.3：/latency 增加 latencyF（带小数的最好延迟，供前端延迟复测按轮次跑时算抖动用）；0.3.2 的亚毫秒抖动保留；其余逻辑不动
	serviceName = "nexus-cfscan-agent"
	basePort    = 13335
	maxPortTry  = 10
)

var tlsPorts = map[int]bool{443: true, 2053: true, 2083: true, 2087: true, 2096: true, 8443: true}

var defaultColoFilter = []string{"HKG", "NRT", "SIN", "ICN", "TPE"}

// ---------------------------------------------------------------------------
// Types (field names match the frontend's AgentScanPayload / AgentResult)
// ---------------------------------------------------------------------------

type Target struct {
	Host string `json:"host"`
	IP   string `json:"ip"`
	Port int    `json:"port"`
	// 每条源的标签（如 "CF官方IP段"、"bestcf.pages.dev/domain/all.txt"），
	// 前端 prepareTargets 记录，后端原样回传到 AgentResult.Source。
	Source string `json:"source,omitempty"`
}

type ScanPayload struct {
	Targets      []Target `json:"targets"`
	Threads      int      `json:"threads"`
	TimeoutMs    int      `json:"timeoutMs"`
	LatencyLimit int      `json:"latencyLimit"`
	SNI          string   `json:"sni"`
	HTTPHost     string   `json:"httpHost"`
	Source       string   `json:"source"`
	// 探针域名（节点域名，如 jpagxr.sidns.xyz）：连通性探针用它当 SNI；
	// 留空则用 speed.cloudflare.com。
	ProbeHost    string   `json:"probeHost,omitempty"`
	Rounds       int      `json:"rounds"`
	LossLimit    float64  `json:"lossLimit"`
	ScanMode     string   `json:"scanMode"`
	PortMode     string   `json:"portMode"`
	ColoFilter   []string `json:"coloFilter"`
	TopN         int      `json:"topN"`
	SpeedURL     string   `json:"speedUrl"`
}

type AgentResult struct {
	Host      string   `json:"host"`
	IP        string   `json:"ip"`
	Port      int      `json:"port"`
	TCPMs     int      `json:"tcpMs"`
	TLSMs     int      `json:"tlsMs"`
	Latency   int      `json:"latency"`
	Colo      string   `json:"colo"`
	Loc       string   `json:"loc"`
	OK        bool     `json:"ok"`
	Error     string   `json:"error"`
	Status    int      `json:"status"`
	TS        int64    `json:"ts"`
	Latencies []int    `json:"latencies,omitempty"`
	LossPct   float64  `json:"lossPct"`
	JitterMs  int      `json:"jitterMs"`
	SpeedMbps *float64 `json:"speedMbps,omitempty"` // v1: always omitted (no speed test)
	Source    string   `json:"source,omitempty"`
}

type taskInfo struct {
	TaskID     string `json:"taskId"`
	Done       int    `json:"done"`
	Total      int    `json:"total"`
	StartedAt  int64  `json:"startedAt"`
	FinishedAt int64  `json:"finishedAt,omitempty"`
}

type statusResp struct {
	OK      bool      `json:"ok"`
	Service string    `json:"service"`
	Version string    `json:"version"`
	Running bool      `json:"running"`
	Task    *taskInfo `json:"task"`
}

type progressResp struct {
	OK              bool          `json:"ok"`
	TaskID          string        `json:"taskId"`
	Running         bool          `json:"running"`
	Done            int           `json:"done"`
	Total           int           `json:"total"`
	Since           int           `json:"since"`
	Count           int           `json:"count"`
	Results         []AgentResult `json:"results"`
	// Filtered: passed latency+handshake but dropped by the colo filter,
	// kept with their colo (cumulative, whole list every poll; the
	// frontend merges into a map, so repeats are idempotent).
	Filtered        []AgentResult `json:"filtered,omitempty"`
	// Attempted: bare IPs whose measurement completed (cumulative, whole
	// list every poll; the frontend uses the latest copy to filter the
	// batch before writing the blacklist, so IPs never scanned because
	// the scan was stopped mid-batch are not blacklisted).
	Attempted       []string     `json:"attempted,omitempty"`
	// Failed: 失败清单（v0.3.1+）。measureTarget 里丢弃的 IP 按死在哪一步记录，
	// 全量累计返回，前端合并进 map 写黑名单时给「未知」分类（重复写幂等）。
	// stage 只取两个值：probe-failed（TLS 握手失败）、not-passed（没走到探针：
	// TCP 拨号失败，或延迟/丢包超阈值）。被停止打断、没测完的 IP 不记。
	Failed          []failedEntry `json:"failed,omitempty"`
	StartedAt       int64         `json:"startedAt"`
	FinishedAt      int64         `json:"finishedAt"`
	RateLimited     bool          `json:"rateLimited,omitempty"`
	RateLimitReason string        `json:"rateLimitReason,omitempty"`
}

// ---------------------------------------------------------------------------
// Task state
// ---------------------------------------------------------------------------

// failedEntry：扫描里丢弃的一个 IP 及其失败阶段（v0.3.1+，随 /progress 返回）。
// Stage 只取两个值：probe-failed（TLS 握手失败）、not-passed（没走到探针：
// TCP 拨号失败，或延迟/丢包超阈值）。探针成功但 trace 没拿到机房的不进这里，
// 那种有结果返回，前端按「在结果里但没 colo」识别为 no-colo。
type failedEntry struct {
	IP    string `json:"ip"`
	Stage string `json:"stage"`
}

type scanTask struct {
	id         string
	total      int
	done       int64 // atomic
	probeFailed int64 // atomic：达标后探针失败被丢弃的个数
	consecProbeFail int64 // atomic：连续探针（TLS 握手）失败次数，成功一次清零；≥rateLimitConsecFail 判限流
	coloDropped int64 // atomic：机房过滤被丢弃的个数
	probed     int64 // atomic：走到探针那步的数量（达标后调 probeConnectivity 前计）
	trace429   int64 // atomic：trace 接口返回 429 的次数（疑似 CF 限流）
	traceFailed int64 // atomic：trace 没拿到 colo 的次数（机房记未知）
	startedAt  int64
	finishedAt int64
	running    bool
	cancel     context.CancelFunc
	// rateLimited/rateLimitReason：检测到 CF 限流时置位（task.mu 保护），
	// 前端轮询 /progress 看到后显示横幅、不再发下一批。
	rateLimited     bool
	rateLimitReason string

	mu sync.Mutex
	// ordered: qualified results in completion order (stable for ?since= polling)
	ordered []AgentResult
	// filtered: passed latency+handshake but dropped by the colo filter,
	// kept with their colo so the frontend can file them in the blacklist
	// by colo instead of losing them. Returned whole (cumulative) with
	// every /progress; the frontend merges into a map, so repeats are
	// idempotent. No extra requests: the colo comes from the trace already
	// fetched for this IP. Never enters ordered/final (not pooled).
	filtered []AgentResult
	// attempted: bare IPs whose measurement completed (any outcome:
	// qualified, colo-filtered, or failed). Recorded in the worker after
	// measureTarget returns while ctx is still alive, so an IP
	// interrupted mid-measurement by a stop is NOT recorded and can be
	// scanned again next time. Returned whole (cumulative) with every
	// /progress; the frontend uses the latest copy to blacklist only IPs
	// that were actually scanned.
	attempted []string
	// failed: 丢弃的 IP 按失败阶段记录（v0.3.1+，measureTarget 的 return nil
	// 分支里记，task.mu 保护；被停止打断的 ctx.Err() 分支不记）。随 /progress
	// 全量累计返回，前端写黑名单时按 stage 把「未知」拆成三组。
	failed []failedEntry
	// final: sorted by latency, capped to topN — set when the task finishes,
	// served to a fresh reader (since=0) after completion.
	final []AgentResult
}

var (
	taskMu      sync.Mutex
	currentTask *scanTask
	taskSeq     int64
)

// 连续探针失败多少次判限流：握手连续失败这么多次、中间无一次通过，
// 视为 CF 在限流。真限流是一刀切的（限上后连续全失败）；死段里总有
// 能通的、或下一批就有好的，不会连续全失败，所以比失败率百分比准。
const rateLimitConsecFail = 50

// setRateLimited 标记任务为限流（只触发一次），记 error 日志并取消扫描 ctx，
// 走现有的停止路径（worker 检查 ctx 后退出，runScan 的 defer 收尾）。
func setRateLimited(task *scanTask, reason string) {
	task.mu.Lock()
	if task.rateLimited {
		task.mu.Unlock()
		return
	}
	task.rateLimited = true
	task.rateLimitReason = reason
	task.mu.Unlock()
	pushLog("error", "检测到 CF 限流，已自动中止扫描：%s", reason)
	if task.cancel != nil {
		task.cancel()
	}
}

// ---------------------------------------------------------------------------
// Scan log (GET /logs) — v2 前端 ScanLogPanel 每 1.5 秒轮询一次。
// 前端要的形状：{"lines": [{"time": "15:04:05", "level": "info"|"warn"|"error", "msg": "..."}]}。
// 只保留最近 300 条；扫描开始/进度/完成/探针失败都经 pushLog 写进来，
// 同时也打到终端 log.Printf，agent 自己的终端日志保留。
// ---------------------------------------------------------------------------

type logLine struct {
	Time  string `json:"time"`
	Level string `json:"level"`
	Msg   string `json:"msg"`
}

var (
	logMu    sync.Mutex
	logLines []logLine
)

const maxLogLines = 300

func pushLog(level, format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	logMu.Lock()
	logLines = append(logLines, logLine{Time: time.Now().Format("15:04:05"), Level: level, Msg: msg})
	if len(logLines) > maxLogLines {
		logLines = append([]logLine(nil), logLines[len(logLines)-maxLogLines:]...)
	}
	logMu.Unlock()
	log.Printf("[%s] %s", level, msg)
}

func handleLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	logMu.Lock()
	lines := append([]logLine(nil), logLines...)
	logMu.Unlock()
	if lines == nil {
		lines = []logLine{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "lines": lines})
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

func ms(d time.Duration) int {
	if d < 0 {
		return 0
	}
	return int(d.Round(time.Millisecond) / time.Millisecond)
}

func isDomain(host string) bool {
	if strings.Contains(host, ":") { // IPv6
		return false
	}
	parts := strings.Split(host, ".")
	if len(parts) == 4 {
		allNum := true
		for _, p := range parts {
			if _, err := strconv.Atoi(p); err != nil {
				allNum = false
				break
			}
		}
		if allNum {
			return false
		}
	}
	return strings.Contains(host, ".")
}

// one TCPing round: plain TCP dial, returns ms or -1 on failure.
// tcpingRound：一次 TCP 拨号，返回原始耗时（不取整）。
// 延迟复测的抖动要亚毫秒精度：拨号 45.1/45.4/45.2ms 取整后全是 45，抖动恒为 0，
// 所以这里返回 time.Duration，由调用方按需取整（扫描判定）或取小数（抖动）。
func tcpingRound(ip string, port int, timeout time.Duration) (time.Duration, error) {
	addr := net.JoinHostPort(ip, strconv.Itoa(port))
	start := time.Now()
	conn, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return 0, err
	}
	_ = conn.Close()
	return time.Since(start), nil
}

// one HTTPing round: measures TTFB. Returns (ttfbMs, tcpMs, tlsMs, err).
// tcpMs/tlsMs come from httptrace; tlsMs is -1 when the port is plain HTTP.
func httpingRound(ip string, port int, host string, timeout time.Duration) (ttfb, tcpMs, tlsMs int, err error) {
	tlsMs = -1
	useTLS := tlsPorts[port]
	scheme := "http"
	if useTLS {
		scheme = "https"
	}
	sni := "speed.cloudflare.com"
	if isDomain(host) {
		sni = host
	}
	var connStart, connDone, tlsDone, firstByte time.Time
	trace := &httptrace.ClientTrace{
		ConnectStart:         func(_, _ string) { connStart = time.Now() },
		ConnectDone:          func(_, _ string, _ error) { connDone = time.Now() },
		TLSHandshakeDone:     func(_ tls.ConnectionState, _ error) { tlsDone = time.Now() },
		GotFirstResponseByte: func() { firstByte = time.Now() },
	}
	dialer := &net.Dialer{Timeout: timeout}
	transport := &http.Transport{
		Proxy: nil, // direct dial only: never use HTTP_PROXY/HTTPS_PROXY
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			// Always dial the raw IP, never the hostname.
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip, strconv.Itoa(port)))
		},
		TLSClientConfig: &tls.Config{ServerName: sni, InsecureSkipVerify: true}, //nolint:gosec // IP dial: cert cannot match; SNI is what matters
	}
	client := &http.Client{Transport: transport, Timeout: timeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	url := fmt.Sprintf("%s://%s/cdn-cgi/trace", scheme, sni)
	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(context.Background(), trace), http.MethodGet, url, nil)
	if err != nil {
		return -1, -1, -1, err
	}
	req.Host = sni
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return -1, -1, -1, err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if firstByte.IsZero() {
		firstByte = time.Now()
	}
	if !connStart.IsZero() && !connDone.IsZero() {
		tcpMs = ms(connDone.Sub(connStart))
	}
	if useTLS && !tlsDone.IsZero() && !connDone.IsZero() {
		tlsMs = ms(tlsDone.Sub(connDone))
	}
	_ = start
	return ms(firstByte.Sub(start)), tcpMs, tlsMs, nil
}

// fetchTrace dials ip:port and reads /cdn-cgi/trace with the given SNI,
// only to learn the edge's colo=/loc=. Returns (colo, loc, ok); ok is
// true only on HTTP 2xx with a colo= line. A plain non-CF server does
// not serve a trace, so it never passes here — but that only affects
// the colo lookup, never the connectivity verdict (see probeConnectivity).
func fetchTrace(ctx context.Context, ip string, port int, useTLS bool, sni string) (string, string, bool, int) {
	dialer := &net.Dialer{}
	transport := &http.Transport{
		Proxy: nil, // direct dial only: never use HTTP_PROXY/HTTPS_PROXY
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			// Always dial the raw IP, never the hostname.
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip, strconv.Itoa(port)))
		},
	}
	if useTLS {
		transport.TLSClientConfig = &tls.Config{ServerName: sni, InsecureSkipVerify: true} //nolint:gosec // IP dial: cert cannot match; SNI is what matters
	}
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	scheme := "http"
	if useTLS {
		scheme = "https"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, scheme+"://"+sni+"/cdn-cgi/trace", nil)
	if err != nil {
		return "", "", false, 0
	}
	req.Host = sni
	resp, err := client.Do(req)
	if err != nil {
		return "", "", false, 0
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return "", "", false, resp.StatusCode
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", "", false, resp.StatusCode
	}
	var colo, loc string
	for _, line := range strings.Split(string(body), "\n") {
		kv := strings.SplitN(strings.TrimSpace(line), "=", 2)
		if len(kv) != 2 {
			continue
		}
		switch kv[0] {
		case "colo":
			colo = kv[1]
		case "loc":
			loc = kv[1]
		}
	}
	if colo == "" {
		return "", "", false, resp.StatusCode
	}
	return colo, loc, true, resp.StatusCode
}

// probeConnectivity checks whether ip:port is usable as a preferred IP
// for the node. parentCtx 是调用方的 ctx（扫描任务的 ctx 或 HTTP 请求的 ctx）：
// 从它派生超时 ctx，这样 /stop 取消扫描时，正在跑的探针也会立刻中断，
// 而不是等它自己的 5 秒超时跑完。
// it must NOT depend on /cdn-cgi/trace under the probeHost SNI, because
// a tunnel domain (e.g. jpagxr.sidns.xyz) is forwarded by the Cloudflare
// edge through the tunnel to the Xray origin, which does not serve
// /cdn-cgi/trace at all; the old code therefore reported every good
// preferred IP as 不通. Real use is TLS + xhttp to that SNI, not an
// HTTP GET of the trace path, so a successful handshake is the correct
// "usable" signal.
//   - TLS ports (443/2053/2083/2087/2096/8443): TLS handshake with
//     SNI = probeHost (a node domain) when it is a non-empty domain,
//     else speed.cloudflare.com. Handshake success = 通. A plain
//     non-CF server cannot complete a TLS handshake, so it still fails.
//   - Other ports: plain TCP dial. Dial success = 通 (a TCP connect
//     that succeeds but whose trace lookup fails still counts as 通:
//     the port is open and reachable; the trace is only a colo hint).
// Colo/loc are then looked up separately with SNI = speed.cloudflare.com
// (a Cloudflare-hosted site whose trace the edge always serves). If
// that lookup fails, ok stays true and colo/loc are left empty.
// Returns (colo, loc, ok); ok is false only on dial / TLS handshake failure.
// tlsHandshakeOK dials ip:port and completes one TLS handshake with the
// given SNI. The whole handshake is bounded by timeout via a connection
// deadline (tls.DialWithDialer only bounds the TCP dial, so a stalled
// handshake could otherwise hang the handler past the frontend timeout).
func tlsHandshakeOK(ip string, port int, sni string, timeout time.Duration) bool {
	addr := net.JoinHostPort(ip, strconv.Itoa(port))
	conn, err := (&net.Dialer{Timeout: timeout}).Dial("tcp", addr)
	if err != nil {
		return false
	}
	_ = conn.SetDeadline(time.Now().Add(timeout))
	tlsConn := tls.Client(conn, &tls.Config{ServerName: sni, InsecureSkipVerify: true}) //nolint:gosec // IP dial: cert cannot match; SNI is what matters
	if err := tlsConn.Handshake(); err != nil {
		_ = conn.Close()
		return false
	}
	_ = tlsConn.Close()
	return true
}

func probeConnectivity(parentCtx context.Context, ip string, port int, timeout time.Duration, probeHost string) (string, string, bool, bool) {
	sni := strings.TrimSpace(probeHost)
	if sni == "" || !isDomain(sni) {
		sni = "speed.cloudflare.com"
	}
	useTLS := tlsPorts[port]
	// 握手用一个 5 秒 ctx；拿机房（trace）单独再起一个 5 秒 ctx，
	// 不共用——握手慢不再挤占拿 trace 的时间，机房识别更稳。
	// 拿 trace 失败只影响机房识别，不影响该 IP 合格：机房为空时
	// 前端按最宽松阈值放行，池子里显示「未知」，可用「重新识别」手动补。
	ctx, cancel := context.WithTimeout(parentCtx, timeout)
	defer cancel()
	addr := net.JoinHostPort(ip, strconv.Itoa(port))
	if useTLS {
		// 先用节点域名当 SNI 握手；握不通再用 speed.cloudflare.com 退一步——
		// 节点域名握手失败不等于 IP 不可用（有些边缘对该 SNI 的处理不一致，
		// 但同一 IP 用 speed 域名能握通、就是个好的 CF 边缘），直接判不通
		// 会把大量好 IP 误杀。退一步握通即算通，机房照常用 speed 域名拿。
		if !tlsHandshakeOK(ip, port, sni, timeout) {
			if sni == "speed.cloudflare.com" || !tlsHandshakeOK(ip, port, "speed.cloudflare.com", timeout) {
				return "", "", false, false
			}
		}
	} else {
		conn, err := (&net.Dialer{Timeout: timeout}).DialContext(ctx, "tcp", addr)
		if err != nil {
			return "", "", false, false
		}
		_ = conn.Close()
	}
	// 拿机房用独立超时：从 parentCtx 重新起 5 秒（不复用上面握手已消耗过的 ctx）；
	// parentCtx 取消时（如 /stop）它同样会取消，v0.2.4 的停止语义不变。不重试（效率）。
	traceCtx, traceCancel := context.WithTimeout(parentCtx, timeout)
	defer traceCancel()
	colo, loc, traceOK, traceStatus := fetchTrace(traceCtx, ip, port, useTLS, "speed.cloudflare.com")
	if !traceOK {
		pushLog("warn", "拿机房失败（trace 未返回 colo）：%s:%d，机房记为未知", ip, port)
	}
	return colo, loc, true, traceStatus == 429
}

// measureRounds runs `rounds` tcping/httping rounds for one target and
// returns the successful latencies, failure count, and best TCP/TLS ms.
// It does no qualification — callers decide what counts as a pass.
// measureRounds：每轮测一次。latencies 是取整毫秒（扫描判定/展示用）；
// latenciesF 是带小数的毫秒（抖动计算用——取整会把 45.1/45.4/45.2 都算成 45，抖动恒为 0）。
func measureRounds(ctx context.Context, t Target, mode string, rounds int, timeout time.Duration) (latencies []int, latenciesF []float64, failures int, tcpBest, tlsBest int) {
	tcpBest = -1
	tlsBest = -1
	for i := 0; i < rounds; i++ {
		select {
		case <-ctx.Done():
			return latencies, latenciesF, failures, tcpBest, tlsBest
		default:
		}
		var lat, tcp, tlsv int
		var latF float64
		var err error
		if mode == "httping" {
			lat, tcp, tlsv, err = httpingRound(t.IP, t.Port, t.Host, timeout)
			latF = float64(lat)
		} else {
			var d time.Duration
			d, err = tcpingRound(t.IP, t.Port, timeout)
			lat = ms(d)
			latF = float64(d) / float64(time.Millisecond)
			tcp, tlsv = lat, -1
		}
		if err != nil || lat < 0 {
			failures++
			continue
		}
		latencies = append(latencies, lat)
		latenciesF = append(latenciesF, latF)
		if tcp >= 0 && (tcpBest < 0 || tcp < tcpBest) {
			tcpBest = tcp
		}
		if tlsv >= 0 && (tlsBest < 0 || tlsv < tlsBest) {
			tlsBest = tlsv
		}
	}
	return latencies, latenciesF, failures, tcpBest, tlsBest
}

// measureTarget runs `rounds` measurements for one target and returns a
// qualified AgentResult, or nil if the target does not qualify.
func measureTarget(ctx context.Context, task *scanTask, t Target, p ScanPayload) *AgentResult {
	timeout := time.Duration(p.TimeoutMs) * time.Millisecond
	rounds := p.Rounds
	if rounds < 1 {
		rounds = 1
	}
	latencies, _, failures, tcpBest, tlsBest := measureRounds(ctx, t, p.ScanMode, rounds, timeout)
	if ctx.Err() != nil {
		return nil
	}
	if len(latencies) == 0 {
		// TCP 拨号全轮失败，没走到探针：记 not-passed。
		task.mu.Lock()
		task.failed = append(task.failed, failedEntry{IP: t.IP, Stage: "not-passed"})
		task.mu.Unlock()
		return nil
	}
	best := latencies[0]
	worst := latencies[0]
	for _, v := range latencies[1:] {
		if v < best {
			best = v
		}
		if v > worst {
			worst = v
		}
	}
	lossPct := float64(failures) / float64(rounds) * 100
	// Qualification: at least one success, best latency within limit,
	// loss within limit. (rounds=3 + lossLimit=10 => all 3 must succeed.)
	// HTTPing 测的是 TTFB，比 TCPing 的 TCP 握手时间天然高，跟 CFData-WEB
	// 一样按倍率放宽阈值：TLS 端口 ×4.0，非 TLS 端口 ×1.3；TCPing 不放宽。
	// 否则 HTTPing 下一个 TCP 只要 45ms 的 IP，TTFB 约 180ms 就会被 180ms
	// 阈值误杀，在别的工具（TCPing 或已放宽阈值）里却能通过。
	effectiveLatencyLimit := p.LatencyLimit
	if p.ScanMode == "httping" {
		if tlsPorts[t.Port] {
			effectiveLatencyLimit = int(float64(p.LatencyLimit) * 4.0)
		} else {
			effectiveLatencyLimit = int(float64(p.LatencyLimit) * 1.3)
		}
	}
	if best > effectiveLatencyLimit || lossPct > p.LossLimit {
		// 延迟或丢包超阈值，没走到探针：记 not-passed。
		task.mu.Lock()
		task.failed = append(task.failed, failedEntry{IP: t.IP, Stage: "not-passed"})
		task.mu.Unlock()
		return nil
	}
	jitter := 0
	if len(latencies) >= 2 {
		jitter = worst - best
	}
	res := &AgentResult{
		Host:      t.Host,
		IP:        t.IP,
		Port:      t.Port,
		TCPMs:     tcpBest,
		TLSMs:     tlsBest,
		Latency:   best,
		OK:        true,
		Error:     "",
		Status:    200,
		TS:        time.Now().UnixMilli(),
		Latencies: latencies,
		LossPct:   lossPct,
		JitterMs:  jitter,
		// 每条目标自带的源标签优先回传，没有才用 payload 级的 source。
		Source: func() string {
			if t.Source != "" {
				return t.Source
			}
			return p.Source
		}(),
	}
	// 连通性探针 + 机房识别，只对达标候选做一次。探针以 TLS 握手
	// （SNI = 节点域名）定通不通，机房另用 speed.cloudflare.com 的
	// trace 拿，拿不到机房不判不通。
	// probeHost 填了节点域名时，探针失败 = 这个优选 IP 连不上该节点，
	// 直接丢掉；留空时沿用旧行为，探针失败不丢结果（colo/loc 留空）。
	probeHost := strings.TrimSpace(p.ProbeHost)
	atomic.AddInt64(&task.probed, 1)
	colo, loc, probeOK, saw429 := probeConnectivity(ctx, t.IP, t.Port, 5*time.Second, probeHost)
	res.Colo, res.Loc = colo, loc
	if saw429 {
		if n := atomic.AddInt64(&task.trace429, 1); n >= 3 {
			setRateLimited(task, fmt.Sprintf("trace 接口返回 429 共 %d 次", n))
		}
	}
	if probeOK && colo == "" {
		atomic.AddInt64(&task.traceFailed, 1)
	}
	// 连续失败 streak：握手成功一次就清零（真限流是连续全失败，中间
	// 有通过就不算）；握手失败才累计，拨号失败（TCP 连不上）不算，
	// 那是路由/端口问题，不是限流。
	if probeOK {
		atomic.StoreInt64(&task.consecProbeFail, 0)
	}
	if probeHost != "" && isDomain(probeHost) && !probeOK {
		atomic.AddInt64(&task.probeFailed, 1)
		// TLS 握手失败：记 probe-failed。
		task.mu.Lock()
		task.failed = append(task.failed, failedEntry{IP: t.IP, Stage: "probe-failed"})
		task.mu.Unlock()
		if n := atomic.AddInt64(&task.consecProbeFail, 1); n >= rateLimitConsecFail {
			setRateLimited(task, fmt.Sprintf("连续 %d 个探针握手失败，中间无通过", n))
		}
		pushLog("warn", "探针失败，已丢弃：%s:%d（SNI %s）", t.IP, t.Port, probeHost)
		return nil
	}
	// 第三方/自定义源是用户手挑的 IP，要的就是全测全出、机房照实回传，
	// 前端再按机房筛；后端按机房丢会把用户已选的 IP 静默丢掉（混着
	// 日/美/欧扫时最明显：只勾亚洲就把 LAX/FRA 全丢了），看着像“失败”。
	// 段扫描（cf/cm/domain）仍按机房过滤，避免 TopN 被不需要的机房占满。
	if colo != "" && len(p.ColoFilter) > 0 && p.Source != "third" {
		allowed := false
		for _, c := range p.ColoFilter {
			if c == colo {
				allowed = true
				break
			}
		}
		if !allowed {
			atomic.AddInt64(&task.coloDropped, 1)
			// 机房过滤掉的也是好 IP（延迟+握手都过了），机房是这次 trace
			// 刚拿到的，留下来随 /progress 返回，前端按机房记进黑名单，
			// 以后想再扫这个机房能直接从黑名单拿出来。不进 ordered，不进池。
			task.mu.Lock()
			task.filtered = append(task.filtered, *res)
			task.mu.Unlock()
			return nil
		}
	}
	return res
}

func runScan(task *scanTask, p ScanPayload, ctx context.Context) {
	started := time.Now()
	defer func() {
		// 批末不再按失败率百分比判限流（死段会误判，见 v0.3.0）：
		// 限流只由两处触发——trace 429 累计>=3（measureTarget 内），
		// 或连续探针握手失败 >=rateLimitConsecFail（measureTarget 内）。
		task.mu.Lock()
		task.running = false
		task.finishedAt = time.Now().UnixMilli()
		// Final list: sorted by latency, capped to topN.
		final := append([]AgentResult(nil), task.ordered...)
		sort.Slice(final, func(i, j int) bool { return final[i].Latency < final[j].Latency })
		if p.TopN > 0 && len(final) > p.TopN {
			final = final[:p.TopN]
		}
		task.final = final
		task.mu.Unlock()
		// 丢弃数只在 >0 时写进日志，没丢弃时不啰嗦。
		dropSuffix := ""
		if pf := atomic.LoadInt64(&task.probeFailed); pf > 0 {
			dropSuffix += fmt.Sprintf("，探针丢弃 %d 个", pf)
		}
		if cd := atomic.LoadInt64(&task.coloDropped); cd > 0 {
			dropSuffix += fmt.Sprintf("，机房过滤 %d 个", cd)
		}
		if tf := atomic.LoadInt64(&task.traceFailed); tf > 0 {
			dropSuffix += fmt.Sprintf("，拿机房失败 %d 个", tf)
		}
		if ctx.Err() == context.DeadlineExceeded {
			pushLog("warn", "扫描超时（10 分钟），已强制停止：已完成 %d/%d，合格 %d 个%s，用时 %s", atomic.LoadInt64(&task.done), task.total, len(final), dropSuffix, time.Since(started).Round(time.Second))
		} else if ctx.Err() != nil {
			pushLog("warn", "扫描已停止：已完成 %d/%d，合格 %d 个%s，用时 %s", atomic.LoadInt64(&task.done), task.total, len(final), dropSuffix, time.Since(started).Round(time.Second))
		} else {
			pushLog("info", "扫描完成：共 %d 个，合格 %d 个%s，用时 %s", task.total, len(final), dropSuffix, time.Since(started).Round(time.Second))
		}
	}()

	// 长扫（大数分批时一批 500 个）每 10 秒报一次进度，免得日志面板长时间没动静。
	progressDone := make(chan struct{})
	go func() {
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-progressDone:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				task.mu.Lock()
				qualified := len(task.ordered)
				task.mu.Unlock()
				pushLog("info", "扫描进行中：已完成 %d/%d，合格 %d 个，用时 %s", atomic.LoadInt64(&task.done), task.total, qualified, time.Since(started).Round(time.Second))
			}
		}
	}()
	defer close(progressDone)

	threads := p.Threads
	if threads < 1 {
		threads = 1
	}
	jobs := make(chan Target)
	var wg sync.WaitGroup
	for i := 0; i < threads; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for t := range jobs {
				res := measureTarget(ctx, task, t, p)
				task.mu.Lock()
				// 只记真正测完的 IP：扫描被停止时正在测的 IP 还没测完，
				// 不能进黑名单（下次还能再扫）。ctx 还活着才记。
				if ctx.Err() == nil {
					task.attempted = append(task.attempted, t.IP)
				}
				if res != nil {
					task.ordered = append(task.ordered, *res)
				}
				task.mu.Unlock()
				atomic.AddInt64(&task.done, 1)
			}
		}()
	}
sendLoop:
	for _, t := range p.Targets {
		select {
		case <-ctx.Done():
			break sendLoop
		case jobs <- t:
		}
	}
	close(jobs)
	wg.Wait()
}

// ---------------------------------------------------------------------------
// Per-row on-demand tests (POST /probe, POST /speed). These never touch the
// running scan; callers must check /status first, and the handlers also
// refuse with 409 while a scan is running.
// ---------------------------------------------------------------------------

type probeReq struct {
	Host      string `json:"host"`
	IP        string `json:"ip"`
	Port      int    `json:"port"`
	ProbeHost string `json:"probeHost"`
	TimeoutMs int    `json:"timeoutMs"`
}

type probeResp struct {
	OK        bool   `json:"ok"`
	Colo      string `json:"colo,omitempty"`
	Loc       string `json:"loc,omitempty"`
	LatencyMs int    `json:"latencyMs"`
	Error     string `json:"error,omitempty"`
}

type speedReq struct {
	Host      string `json:"host"`
	IP        string `json:"ip"`
	Port      int    `json:"port"`
	ProbeHost string `json:"probeHost"`
	SpeedURL  string `json:"speedUrl"`
	TimeoutMs int    `json:"timeoutMs"`
}

type speedResp struct {
	OK        bool    `json:"ok"`
	SpeedMbps float64 `json:"speedMbps"`
	Bytes     int64   `json:"bytes"`
	ElapsedMs int     `json:"elapsedMs"`
	Error     string  `json:"error,omitempty"`
}

// scanRunning reports whether a scan task is currently running.
func scanRunning() bool {
	t := snapshotTask()
	return t != nil && t.running
}

// probeSNI returns the SNI/Host to use: the probe domain when it is a
// non-empty domain, else speed.cloudflare.com.
func probeSNI(probeHost string) string {
	sni := strings.TrimSpace(probeHost)
	if sni == "" || !isDomain(sni) {
		return "speed.cloudflare.com"
	}
	return sni
}

// handleProbe: POST /probe — single IP/port connectivity probe.
func handleProbe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	if scanRunning() {
		writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "scan running"})
		return
	}
	var req probeReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid JSON: " + err.Error()})
		return
	}
	if req.IP == "" || req.Port <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "ip and port are required"})
		return
	}
	timeout := time.Duration(req.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	start := time.Now()
	colo, loc, ok, _ := probeConnectivity(r.Context(), req.IP, req.Port, timeout, req.ProbeHost)
	resp := probeResp{OK: ok, Colo: colo, Loc: loc, LatencyMs: ms(time.Since(start))}
	if !ok {
		resp.Error = "探针连接失败（TLS 握手失败或端口不通）"
		pushLog("warn", "单点探针失败：%s:%d（SNI %s）", req.IP, req.Port, req.ProbeHost)
	}
	writeJSON(w, http.StatusOK, resp)
}

type latencyReq struct {
	Host      string `json:"host"`
	IP        string `json:"ip"`
	Port      int    `json:"port"`
	ScanMode  string `json:"scanMode"`
	Rounds    int    `json:"rounds"`
	TimeoutMs int    `json:"timeoutMs"`
}

type latencyResp struct {
	OK        bool    `json:"ok"`
	Latency   int     `json:"latency,omitempty"`
	Latencies []int   `json:"latencies,omitempty"`
	// 单轮精确延迟（带小数）：前端延迟复测现在按轮次跑（每轮每个 IP 只拨一次，
	// 3 轮样本由前端攒起来算抖动）；整毫秒取整会把 45.1/45.4/45.2 都算成 45，
	// 所以这里多给一个带小数的最好延迟，前端优先用它当本轮样本。
	LatencyF  float64 `json:"latencyF,omitempty"`
	// 丢包/抖动去掉 omitempty：0% / 0ms 是有效值，必须发出来；
	// 否则前端收不到字段，会用空值把原来存的丢包/抖动盖掉、显示成 -。
	LossPct   float64 `json:"lossPct"`
	JitterMs  float64 `json:"jitterMs"`
	Error     string  `json:"error,omitempty"`
}

// handleLatency: POST /latency — re-measure one saved IP:port's true latency.
// Runs the same tcping/httping rounds as a scan (default 3) and returns the
// best latency plus loss/jitter, with no pass/fail filter: the caller wants
// the real number, even if it is above the scan limit.
func handleLatency(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	if scanRunning() {
		writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "scan running"})
		return
	}
	var req latencyReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid JSON: " + err.Error()})
		return
	}
	if req.IP == "" || req.Port <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "ip and port are required"})
		return
	}
	rounds := req.Rounds
	if rounds < 1 {
		rounds = 3
	}
	if rounds > 5 {
		rounds = 5
	}
	timeout := time.Duration(req.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	mode := req.ScanMode
	if mode != "httping" {
		mode = "tcping"
	}
	t := Target{Host: req.Host, IP: req.IP, Port: req.Port}
	latencies, latenciesF, failures, _, _ := measureRounds(r.Context(), t, mode, rounds, timeout)
	if len(latencies) == 0 {
		writeJSON(w, http.StatusOK, latencyResp{OK: false, Error: "测延迟失败：全部轮次不通"})
		return
	}
	best := latencies[0]
	for _, v := range latencies[1:] {
		if v < best {
			best = v
		}
	}
	lossPct := float64(failures) / float64(rounds) * 100
	// 带小数的最好延迟（单轮样本，前端延迟复测按轮次跑时用它当本轮样本）
	bestF := 0.0
	if len(latenciesF) > 0 {
		bestF = latenciesF[0]
		for _, v := range latenciesF[1:] {
			if v < bestF {
				bestF = v
			}
		}
		bestF = math.Round(bestF*10) / 10
	}
	// 抖动用带小数的毫秒算（最大-最小），保留 1 位小数；
	// 整毫秒取整会把 45.1/45.4/45.2 都算成 45，抖动恒为 0，看着像没测出数据。
	jitter := 0.0
	if len(latenciesF) >= 2 {
		worstF := latenciesF[0]
		minF := latenciesF[0]
		for _, v := range latenciesF[1:] {
			if v < minF {
				minF = v
			}
			if v > worstF {
				worstF = v
			}
		}
		jitter = math.Round((worstF-minF)*10) / 10
	}
	writeJSON(w, http.StatusOK, latencyResp{OK: true, Latency: best, Latencies: latencies, LatencyF: bestF, LossPct: lossPct, JitterMs: jitter})
}

// handleSpeed: POST /speed — single IP/port download speed test.
// Downloads via ip:port with SNI = the speed URL's own host
// (speed.cloudflare.com). 窗口测速（参考 CFData-WEB runWindowedSpeedTest）：
// 不再下固定 5MB——慢速/被限速的边缘下不完就报 context deadline exceeded，
// 改为 6 秒窗口内能下多少算多少，按字节数/时间算速度。慢速报低速，
// 只有 6 秒内 0 字节才算失败。整体须小于前端 /speed 的 15 s 超时，后端先回。
// NOTE: never use probeHost as SNI here — the speed file lives on
// the speed URL's own host (自家 Pages 20MB 文件), and a node domain as SNI routes the request to
// the node (or fails the handshake), so every test fails.
func handleSpeed(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	if scanRunning() {
		writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "scan running"})
		return
	}
	var req speedReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid JSON: " + err.Error()})
		return
	}
	if req.IP == "" || req.Port <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "ip and port are required"})
		return
	}
	speedURL := strings.TrimSpace(req.SpeedURL)
	if speedURL == "" || speedURL == "auto" {
		speedURL = "https://speed.cloudflare.com/__down?bytes=99999999"
	}
	// 窗口测速不用固定总时长：建连用 dialTimeout，读数用 6 秒窗口，
	// 整体由下面 client.Timeout（14 s）兜底，须小于前端 /speed 的 15 s 超时。
	dialTimeout := 5 * time.Second
	if req.TimeoutMs > 0 && time.Duration(req.TimeoutMs)*time.Millisecond < dialTimeout {
		dialTimeout = time.Duration(req.TimeoutMs) * time.Millisecond
	}
	// SNI 必须用测速地址自己的域名：文件在测速地址自己的域名上（speed.cloudflare.com 的 __down 接口），
	// 拿探针域名（节点域名）当 SNI 会把请求指到节点那边去，文件不存在，全都失败。
	speedHost := "speed.cloudflare.com"
	if u, err := url.Parse(speedURL); err == nil && u.Hostname() != "" {
		speedHost = u.Hostname()
	}
	sni := speedHost
	useTLS := strings.HasPrefix(strings.ToLower(speedURL), "https://")
	dialer := &net.Dialer{Timeout: dialTimeout}
	transport := &http.Transport{
		Proxy: nil, // direct dial only: never use HTTP_PROXY/HTTPS_PROXY
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, net.JoinHostPort(req.IP, strconv.Itoa(req.Port)))
		},
	}
	if useTLS {
		transport.TLSClientConfig = &tls.Config{ServerName: sni, InsecureSkipVerify: true} //nolint:gosec // IP dial: cert cannot match; SNI is what matters
	}
	// 整体兜底 14 s（须小于前端 /speed 的 15 s 超时）；读数窗口固定 6 秒。
	client := &http.Client{Transport: transport, Timeout: 14 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	httpReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, speedURL, nil)
	if err != nil {
		writeJSON(w, http.StatusOK, speedResp{OK: false, Error: "测速地址无效：" + err.Error()})
		return
	}
	httpReq.Host = sni
	httpReq.Header.Set("User-Agent", "Mozilla/5.0")
	httpReq.Header.Set("Accept-Encoding", "identity")
	start := time.Now()
	resp, err := client.Do(httpReq)
	if err != nil {
		writeJSON(w, http.StatusOK, speedResp{OK: false, ElapsedMs: ms(time.Since(start)), Error: "下载失败：" + err.Error()})
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		if resp.StatusCode == http.StatusTooManyRequests {
			writeJSON(w, http.StatusOK, speedResp{OK: false, ElapsedMs: ms(time.Since(start)), Error: "测速限流"})
			return
		}
		writeJSON(w, http.StatusOK, speedResp{OK: false, ElapsedMs: ms(time.Since(start)), Error: fmt.Sprintf("HTTP %d", resp.StatusCode)})
		return
	}
	// 6 秒窗口读数（参考 CFData-WEB runWindowedSpeedTest）：独立 goroutine 读 chunk，
	// 主循环在“6 秒到 / 读完 / 出错”时结束。读到的字节数除以实际耗时就是速度；
	// 慢速只会报低速，不会超时报错；只有 0 字节才算失败。
	buf := make([]byte, 32*1024)
	var totalBytes int64
	timeout := time.After(6 * time.Second)
	measuredStart := time.Now()
	type readChunk struct {
		n   int
		err error
	}
	chunks := make(chan readChunk, 16)
	readerDone := make(chan struct{})
	readerCtx, readerCancel := context.WithCancel(context.Background())
	defer readerCancel()
	go func() {
		defer close(readerDone)
		for {
			n, err := resp.Body.Read(buf)
			select {
			case chunks <- readChunk{n: n, err: err}:
			case <-readerCtx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()
	done := false
loop:
	for !done {
		select {
		case <-timeout:
			done = true
		case chunk := <-chunks:
			if chunk.n > 0 {
				totalBytes += int64(chunk.n)
			}
			if chunk.err != nil {
				done = true
				break loop
			}
		}
	}
	readerCancel()
	resp.Body.Close()
	<-readerDone
	elapsed := time.Since(measuredStart)
	elapsedMs := ms(time.Since(start))
	if totalBytes <= 0 {
		writeJSON(w, http.StatusOK, speedResp{OK: false, ElapsedMs: elapsedMs, Error: "未下载到数据"})
		return
	}
	secs := elapsed.Seconds()
	if secs <= 0 {
		secs = 0.001
	}
	// 下载速度按 MB/s 算：字节数 ÷ 秒数 ÷ 1e6。字段名 speedMbps 是旧名字，
	// 实际值现在是 MB/s，前端按 MB/s 显示就对了。旧的已保存速度还是 Mbps 的数，重测一次就正过来。
	mBps := float64(totalBytes) / secs / 1e6
	mBps = float64(int(mBps*100)) / 100
	writeJSON(w, http.StatusOK, speedResp{OK: true, SpeedMbps: mBps, Bytes: totalBytes, ElapsedMs: elapsedMs})
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func cors(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next(w, r)
	}
}

func snapshotTask() *scanTask {
	taskMu.Lock()
	defer taskMu.Unlock()
	return currentTask
}

func handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	t := snapshotTask()
	resp := statusResp{OK: true, Service: serviceName, Version: version}
	if t != nil {
		resp.Running = t.running
		resp.Task = &taskInfo{TaskID: t.id, Done: int(atomic.LoadInt64(&t.done)), Total: t.total, StartedAt: t.startedAt, FinishedAt: t.finishedAt}
	}
	writeJSON(w, http.StatusOK, resp)
}

func handleScan(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	var p ScanPayload
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		pushLog("error", "扫描请求无效 JSON：%v", err)
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid JSON: " + err.Error()})
		return
	}
	if len(p.Targets) == 0 {
		pushLog("warn", "扫描请求没有目标 IP，已拒绝")
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "no targets"})
		return
	}
	// Defaults (same as the frontend's DEFAULT_SCAN_PARAMS).
	// 扫描固定 1 轮粗筛；超时不再由前端传，后端按线程数自动算：
	// 超时 = 1500 + 线程数×50，最低 2000，封顶 5000；
	// TopN 不传（0）= 返回全部达标结果，不截取。
	if p.Threads < 1 {
		p.Threads = 32
	}
	if p.TimeoutMs <= 0 {
		p.TimeoutMs = 1500 + p.Threads*50
		if p.TimeoutMs < 2000 {
			p.TimeoutMs = 2000
		}
		if p.TimeoutMs > 5000 {
			p.TimeoutMs = 5000
		}
	}
	if p.LatencyLimit <= 0 {
		p.LatencyLimit = 180
	}
	if p.LossLimit < 0 {
		p.LossLimit = 10
	}
	if p.Rounds < 1 {
		p.Rounds = 1
	}
	if p.ScanMode != "httping" {
		p.ScanMode = "tcping"
	}
	if p.ColoFilter == nil {
		p.ColoFilter = append([]string(nil), defaultColoFilter...)
	}
	p.ProbeHost = strings.TrimSpace(p.ProbeHost)
	// NOTE: portMode is accepted but not acted on — the frontend already
	// picks the port per target. speedUrl is accepted but ignored in v1
	// (no download speed test).

	taskMu.Lock()
	if currentTask != nil && currentTask.running {
		taskMu.Unlock()
		pushLog("warn", "扫描请求被拒绝：已有扫描在进行")
		writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "a scan is already running"})
		return
	}
	taskSeq++
	// 任务最长 10 分钟：超时自动取消，防止 worker 卡住导致任务永远跑不完、/stop 也杀不掉。
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	task := &scanTask{
		id:        fmt.Sprintf("task-%d", taskSeq),
		total:     len(p.Targets),
		startedAt: time.Now().UnixMilli(),
		running:   true,
		cancel:    cancel,
	}
	currentTask = task
	taskMu.Unlock()

	probe := strings.TrimSpace(p.ProbeHost)
	if probe == "" {
		probe = "未设置"
	}
	pushLog("info", "开始扫描：共 %d 个目标，%d 线程，%s 模式，延迟上限 %dms，探针域名 %s", task.total, p.Threads, p.ScanMode, p.LatencyLimit, probe)
	go runScan(task, p, ctx)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "taskId": task.id, "total": task.total})
}

func handleProgress(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	since, _ := strconv.Atoi(r.URL.Query().Get("since"))
	if since < 0 {
		since = 0
	}
	t := snapshotTask()
	if t == nil {
		writeJSON(w, http.StatusOK, progressResp{OK: true, Running: false, Results: []AgentResult{}})
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	resp := progressResp{
		OK:              true,
		TaskID:          t.id,
		Running:         t.running,
		Done:            int(atomic.LoadInt64(&t.done)),
		Total:           t.total,
		Since:           since,
		StartedAt:       t.startedAt,
		FinishedAt:      t.finishedAt,
		Results:         []AgentResult{},
		RateLimited:     t.rateLimited,
		RateLimitReason: t.rateLimitReason,
	}
	// Fresh read (since=0) of a finished task gets the final sorted,
	// topN-capped list. Incremental polling gets the stable
	// completion-order list so ?since= offsets never shift.
	list := t.ordered
	if !t.running && since == 0 && t.final != nil {
		list = t.final
	}
	if since < len(list) {
		chunk := append([]AgentResult(nil), list[since:]...)
		resp.Results = chunk
		resp.Count = len(chunk)
	}
	// filtered 全量累计返回（前端按 IP 合并进 map，重复写幂等）。
	if len(t.filtered) > 0 {
		resp.Filtered = append([]AgentResult(nil), t.filtered...)
	}
	// attempted 全量累计返回（前端用最新一份过滤本批，只记真正扫过的 IP）。
	if len(t.attempted) > 0 {
		resp.Attempted = append([]string(nil), t.attempted...)
	}
	// failed 全量累计返回（前端按 IP 合并进 map，重复写幂等）。
	if len(t.failed) > 0 {
		resp.Failed = append([]failedEntry(nil), t.failed...)
	}
	writeJSON(w, http.StatusOK, resp)
}

func handleStop(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	t := snapshotTask()
	if t != nil && t.running && t.cancel != nil {
		t.cancel()
		pushLog("info", "收到停止扫描请求")
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func main() {
	log.SetOutput(os.Stdout)
	var ln net.Listener
	var err error
	port := 0
	for p := basePort; p < basePort+maxPortTry; p++ {
		ln, err = net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p)))
		if err == nil {
			port = p
			break
		}
	}
	if ln == nil {
		log.Fatalf("cannot listen on 127.0.0.1:%d-%d: %v", basePort, basePort+maxPortTry-1, err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/status", cors(handleStatus))
	mux.HandleFunc("/scan", cors(handleScan))
	mux.HandleFunc("/progress", cors(handleProgress))
	mux.HandleFunc("/stop", cors(handleStop))
	mux.HandleFunc("/probe", cors(handleProbe))
	mux.HandleFunc("/speed", cors(handleSpeed))
	mux.HandleFunc("/latency", cors(handleLatency))
	mux.HandleFunc("/logs", cors(handleLogs))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not found"})
	})
	pushLog("info", "nexus-cfscan-agent %s listening on http://127.0.0.1:%d", version, port)
	pushLog("info", "endpoints: GET /status, POST /scan, GET /progress?since=N, POST /stop, POST /probe, POST /speed, POST /latency, GET /logs")
	if err := http.Serve(ln, mux); err != nil {
		log.Fatal(err)
	}
}
