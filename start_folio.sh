#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
label=local.kiwear.notes
server="$PWD/app/server.py"
url=http://127.0.0.1:18761/
log_dir="/tmp/kiwear-$UID"
log="$log_dir/kiwear.log"

service_info() {
    launchctl print "gui/$UID/$label" 2>/dev/null || launchctl list "$label" 2>/dev/null
}
registered() {
    service_info >/dev/null
}
ready() {
    curl --noproxy '*' -fsS --max-time 1 "$url" 2>/dev/null | grep -Eq 'name="(workspace-token|kiwear-token)"'
}
listening() {
    lsof -nP -iTCP:18761 -sTCP:LISTEN >/dev/null 2>&1
}
case "${1:-start}" in
    start)
        if info=$(service_info); then
            if [[ "$info" != *"$server"* ]]; then
                echo "检测到其他路径的旧服务。请保存编辑，执行 start_folio.sh stop 后再启动。" >&2
                exit 1
            fi
        else
            if listening; then
                echo "端口 18761 已被其他进程占用，未启动。" >&2
                exit 1
            fi
            umask 077
            mkdir -p "$log_dir"
            if [[ -L "$log_dir" || ! -O "$log_dir" || -L "$log" ]]; then
                echo "日志目录或文件不安全，未启动：$log_dir" >&2
                exit 1
            fi
            chmod 700 "$log_dir"
            touch "$log"
            launchctl submit -l "$label" -o "$log" -e "$log" -- "$(command -v python3)" "$server" 18761
        fi
        for attempt in {1..50}; do
            if ready; then
                echo "Folio 已在后台运行  $url"
                if (( $# == 0 )); then open "$url"; fi
                exit 0
            fi
            sleep 0.1
        done
        echo "Folio 未就绪，请查看 $log" >&2
        exit 1
        ;;
    stop)
        if ! registered; then
            echo 'Folio 后台服务已停止'
            exit 0
        fi
        launchctl remove "$label"
        for attempt in {1..50}; do
            if ! registered && ! ready; then
                echo 'Folio 已停止'
                exit 0
            fi
            sleep 0.1
        done
        echo '未能确认 Folio 已停止' >&2
        exit 1
        ;;
    *)
        echo "用法：${0:t} [start|stop]" >&2
        exit 2
        ;;
esac
