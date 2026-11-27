using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.SignalR;

namespace WheelApp;

/// <summary>Who a SignalR connection is, once it has joined a room.</summary>
public sealed record ConnInfo(string RoomId, bool IsAdmin, string? DeviceId, HubCallerContext Context);

public sealed partial class RoomManager(IHubContext<RoomHub> hub, ILogger<RoomManager> log)
{
    public const int MaxRooms = 500;
    public const int MaxItems = 500;
    public const int MaxParticipantsLimit = 500;
    public const int SpinDurationMs = 5000;
    public const int SpinLeadMs = 600;
    public static readonly TimeSpan ReconnectGrace = TimeSpan.FromSeconds(30);
    public static readonly TimeSpan RoomIdleTimeout = TimeSpan.FromHours(6);

    static readonly string[] Themes = ["classic", "neon", "minimal", "luxury", "macaron"];
    const string RoomAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

    readonly ConcurrentDictionary<string, Room> _rooms = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, ConnInfo> _conns = new();

    public static string ParticipantGroup(string roomId) => $"p:{roomId}";
    public static string AdminGroup(string roomId) => $"a:{roomId}";
    static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    static string NewSecret() => Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();

    [GeneratedRegex("^#[0-9a-fA-F]{6}$")]
    private static partial Regex ColorRegex();

    public ConnInfo? GetConn(string connectionId) => _conns.GetValueOrDefault(connectionId);

    // ---------- rooms ----------

    public Room? CreateRoom()
    {
        if (_rooms.Count >= MaxRooms) return null;
        for (var attempt = 0; attempt < 20; attempt++)
        {
            var room = new Room
            {
                Id = RandomNumberGenerator.GetString(RoomAlphabet, 6),
                AdminKey = NewSecret(),
                HostKey = NewSecret(),
                LastActivity = Now(),
            };
            if (_rooms.TryAdd(room.Id, room))
            {
                log.LogInformation("Room {RoomId} created", room.Id);
                return room;
            }
        }
        return null;
    }

    public AdminState? RegisterAdmin(string roomId, string adminKey, HubCallerContext ctx)
    {
        if (!_rooms.TryGetValue(roomId, out var room) || !KeyEquals(room.AdminKey, adminKey)) return null;
        lock (room.Gate)
        {
            room.AdminConnections.Add(ctx.ConnectionId);
            room.LastActivity = Now();
            _conns[ctx.ConnectionId] = new ConnInfo(room.Id, IsAdmin: true, DeviceId: null, ctx);
            return SnapshotAdmin(room);
        }
    }

    // ---------- join / leave ----------

    public JoinResult Join(string roomId, string? name, string? token, string? hostKey, HubCallerContext ctx,
        out string? replacedConnection)
    {
        replacedConnection = null;
        if (!_rooms.TryGetValue(roomId ?? "", out var room)) return new JoinResult(false, "not_found");

        name = (name ?? "").Trim();
        if (name.Length is 0 or > 20) return new JoinResult(false, "bad_name");

        lock (room.Gate)
        {
            var hasHostKey = !string.IsNullOrEmpty(hostKey) && KeyEquals(room.HostKey, hostKey);
            string? deviceId = null;
            if (!string.IsNullOrEmpty(token)) room.TokenToDevice.TryGetValue(token, out deviceId);

            if (deviceId is not null && room.Banned.ContainsKey(deviceId))
                return new JoinResult(false, "banned");

            if (deviceId is not null && room.Participants.TryGetValue(deviceId, out var existing))
            {
                // Same device coming back (refresh, reconnect, second tab): it still holds its slot.
                if (existing.ConnectionId is not null && existing.ConnectionId != ctx.ConnectionId)
                {
                    replacedConnection = existing.ConnectionId;
                    _conns.TryRemove(existing.ConnectionId, out _);
                }
                existing.ConnectionId = ctx.ConnectionId;
                existing.DisconnectedAt = null;
                existing.Name = name;
            }
            else
            {
                if (room.Settings.IsLocked && !hasHostKey)
                    return new JoinResult(false, "locked");

                var limit = room.Settings.MaxParticipants;
                var reserved = room.Settings.ReserveHostSlot && room.HostDeviceId is null && !hasHostKey ? 1 : 0;
                if (room.Participants.Count >= limit - reserved)
                    return new JoinResult(false, "full", OnlineCount: room.Participants.Count, MaxParticipants: limit);

                if (deviceId is null)
                {
                    token = NewSecret();
                    deviceId = NewSecret()[..12];
                    room.TokenToDevice[token] = deviceId;
                }
                room.Participants[deviceId] = new Participant
                {
                    DeviceId = deviceId,
                    Name = name,
                    ConnectionId = ctx.ConnectionId,
                    JoinedAt = Now(),
                };
            }

            if (hasHostKey) room.HostDeviceId = deviceId;
            Touch(room);
            _conns[ctx.ConnectionId] = new ConnInfo(room.Id, IsAdmin: false, deviceId, ctx);
            return new JoinResult(true, Token: token, DeviceId: deviceId, State: SnapshotPublic(room));
        }
    }

    public Room? Disconnected(string connectionId)
    {
        if (!_conns.TryRemove(connectionId, out var info)) return null;
        if (!_rooms.TryGetValue(info.RoomId, out var room)) return null;
        lock (room.Gate)
        {
            if (info.IsAdmin)
            {
                room.AdminConnections.Remove(connectionId);
                return null;
            }
            if (info.DeviceId is not null
                && room.Participants.TryGetValue(info.DeviceId, out var p)
                && p.ConnectionId == connectionId)
            {
                p.ConnectionId = null;
                p.DisconnectedAt = Now();
                Touch(room);
                return room;
            }
        }
        return null;
    }

    // ---------- spin ----------

    public string? Spin(ConnInfo caller)
    {
        var room = GetRoom(caller);
        SpinState spin;
        lock (room.Gate)
        {
            if (room.Spin.IsSpinning) return "輪盤正在轉動中";
            if (room.Items.Count == 0) return "號碼清單是空的";

            string triggeredBy;
            if (caller.IsAdmin) triggeredBy = "主控台";
            else
            {
                if (caller.DeviceId is null || !room.Participants.TryGetValue(caller.DeviceId, out var p) || !p.Online)
                    return "您不在房間內";
                if (room.Settings.HostOnlyMode && room.HostDeviceId != caller.DeviceId)
                    return "只有主持人可以轉動";
                triggeredBy = p.Name;
            }

            var total = room.Items.Sum(i => i.Weight);
            var pick = RandomNumberGenerator.GetInt32(int.MaxValue) / (double)int.MaxValue * total;
            int index = 0;
            double start = 0;
            for (; index < room.Items.Count - 1; index++)
            {
                if (pick < start + room.Items[index].Weight) break;
                start += room.Items[index].Weight;
            }
            var winner = room.Items[index];

            // Angles are clockwise from 12 o'clock. A point at angle θ on the wheel is shown at θ + rotation,
            // so the pointer (at 0) lands on θ when rotation ≡ -θ (mod 2π).
            const double Tau = Math.PI * 2;
            var segStart = start / total * Tau;
            var segWidth = winner.Weight / total * Tau;
            var theta = segStart + segWidth * (0.1 + 0.8 * RandomNumberGenerator.GetInt32(1_000_000) / 1_000_000.0);
            var from = Mod(room.Rotation, Tau);
            var target = Mod(Tau - theta, Tau);
            var to = from + 6 * Tau + Mod(target - from, Tau);

            room.Spin = new SpinState
            {
                SpinId = room.Spin.SpinId + 1,
                IsSpinning = true,
                WinnerId = winner.Id,
                WinnerName = winner.Name,
                FromRotation = from,
                ToRotation = to,
                StartAt = Now() + SpinLeadMs,
                DurationMs = SpinDurationMs,
                TriggeredBy = triggeredBy,
            };
            spin = room.Spin.Clone();
            Touch(room);
        }

        _ = FinishSpinAsync(room, spin);
        return null;
    }

    async Task FinishSpinAsync(Room room, SpinState spin)
    {
        await Task.Delay(SpinLeadMs + spin.DurationMs);
        lock (room.Gate)
        {
            if (room.Spin.SpinId != spin.SpinId || !room.Spin.IsSpinning) return;
            room.Spin.IsSpinning = false;
            room.Rotation = Mod(spin.ToRotation, Math.PI * 2);
            room.History.Add(new HistoryEntry(room.History.Count + 1, spin.WinnerName!, spin.TriggeredBy!, Now()));
            if (room.Settings.RemoveWinner) room.Items.RemoveAll(i => i.Id == spin.WinnerId);
            Touch(room);
        }
        await Broadcast(room);
    }

    // ---------- admin operations ----------

    public string? UpdateSettings(ConnInfo admin, RoomSettings s)
    {
        var room = GetRoom(admin);
        lock (room.Gate)
        {
            s.MaxParticipants = Math.Clamp(s.MaxParticipants, 1, MaxParticipantsLimit);
            room.Settings = s.Clone();
            Touch(room);
        }
        return null;
    }

    public string? SetTheme(ConnInfo admin, string theme)
    {
        if (!Themes.Contains(theme)) return "未知的樣式";
        var room = GetRoom(admin);
        lock (room.Gate) { room.Theme = theme; Touch(room); }
        return null;
    }

    public string? SetItems(ConnInfo admin, List<WheelItem>? items)
    {
        items ??= [];
        if (items.Count > MaxItems) return $"號碼最多 {MaxItems} 個";
        var seen = new HashSet<string>();
        var clean = new List<WheelItem>(items.Count);
        foreach (var i in items)
        {
            var name = (i.Name ?? "").Trim();
            if (name.Length == 0) continue;
            if (name.Length > 40) name = name[..40];
            var id = string.IsNullOrWhiteSpace(i.Id) || i.Id.Length > 64 || !seen.Add(i.Id) ? NewSecret()[..8] : i.Id;
            seen.Add(id);
            clean.Add(new WheelItem
            {
                Id = id,
                Name = name,
                Weight = double.IsFinite(i.Weight) && i.Weight > 0 ? Math.Min(i.Weight, 1000) : 1,
                Color = i.Color is not null && ColorRegex().IsMatch(i.Color) ? i.Color : null,
            });
        }

        var room = GetRoom(admin);
        lock (room.Gate)
        {
            if (room.Spin.IsSpinning) return "轉動中無法修改號碼";
            room.Items = clean;
            Touch(room);
        }
        return null;
    }

    public string? SetHost(ConnInfo admin, string? deviceId)
    {
        var room = GetRoom(admin);
        lock (room.Gate)
        {
            if (deviceId is not null && !room.Participants.ContainsKey(deviceId)) return "找不到該裝置";
            room.HostDeviceId = deviceId;
            Touch(room);
        }
        return null;
    }

    public string RegenerateHostKey(ConnInfo admin)
    {
        var room = GetRoom(admin);
        lock (room.Gate) { room.HostKey = NewSecret(); Touch(room); return room.HostKey; }
    }

    public string? ClearHistory(ConnInfo admin)
    {
        var room = GetRoom(admin);
        lock (room.Gate) { room.History.Clear(); Touch(room); }
        return null;
    }

    public string? Unban(ConnInfo admin, string deviceId)
    {
        var room = GetRoom(admin);
        lock (room.Gate) { room.Banned.Remove(deviceId); Touch(room); }
        return null;
    }

    /// <summary>Removes devices from the room (optionally banning them) and returns their live connections.</summary>
    public List<ConnInfo> Kick(ConnInfo admin, IEnumerable<string> deviceIds, bool ban)
    {
        var room = GetRoom(admin);
        var kicked = new List<ConnInfo>();
        lock (room.Gate)
        {
            foreach (var id in deviceIds.Distinct())
            {
                if (!room.Participants.Remove(id, out var p)) continue;
                if (ban) room.Banned[id] = new BannedDevice { DeviceId = id, Name = p.Name, BannedAt = Now() };
                if (room.HostDeviceId == id) room.HostDeviceId = null;
                if (p.ConnectionId is not null && _conns.TryRemove(p.ConnectionId, out var c)) kicked.Add(c);
            }
            Touch(room);
        }
        return kicked;
    }

    public List<string> AllParticipantIds(ConnInfo admin, bool includeHost)
    {
        var room = GetRoom(admin);
        lock (room.Gate)
            return room.Participants.Keys.Where(id => includeHost || id != room.HostDeviceId).ToList();
    }

    // ---------- housekeeping ----------

    public async Task SweepAsync()
    {
        var now = Now();
        foreach (var room in _rooms.Values)
        {
            bool changed = false, remove = false;
            lock (room.Gate)
            {
                foreach (var p in room.Participants.Values.ToList())
                {
                    if (p.DisconnectedAt is { } at && now - at > ReconnectGrace.TotalMilliseconds)
                    {
                        room.Participants.Remove(p.DeviceId);
                        if (room.HostDeviceId == p.DeviceId) room.HostDeviceId = null;
                        changed = true;
                    }
                }
                if (changed) Touch(room);
                remove = room.AdminConnections.Count == 0
                         && room.Participants.Count == 0
                         && now - room.LastActivity > RoomIdleTimeout.TotalMilliseconds;
            }
            if (remove)
            {
                _rooms.TryRemove(room.Id, out _);
                log.LogInformation("Room {RoomId} removed after idling", room.Id);
            }
            else if (changed) await Broadcast(room);
        }
    }

    public async Task Broadcast(Room room)
    {
        PublicState pub;
        AdminState adm;
        lock (room.Gate)
        {
            pub = SnapshotPublic(room);
            adm = SnapshotAdmin(room, pub);
        }
        await Task.WhenAll(
            hub.Clients.Group(ParticipantGroup(room.Id)).SendAsync("State", pub),
            hub.Clients.Group(AdminGroup(room.Id)).SendAsync("AdminState", adm));
    }

    public Room GetRoom(ConnInfo c) =>
        _rooms.TryGetValue(c.RoomId, out var r) ? r : throw new HubException("房間已不存在");

    // ---------- helpers (call with room.Gate held) ----------

    static void Touch(Room room)
    {
        room.Version++;
        room.LastActivity = Now();
    }

    static PublicState SnapshotPublic(Room room)
    {
        string? hostName = room.HostDeviceId is not null && room.Participants.TryGetValue(room.HostDeviceId, out var h)
            ? h.Name : null;
        return new PublicState(
            room.Version,
            room.Id,
            room.Theme,
            room.Settings.Clone(),
            room.Items.Select(i => new WheelItem { Id = i.Id, Name = i.Name, Weight = i.Weight, Color = i.Color }).ToList(),
            room.Spin.Clone(),
            room.Rotation,
            room.History.ToList(),
            room.Participants.Count,
            room.HostDeviceId,
            hostName);
    }

    static AdminState SnapshotAdmin(Room room, PublicState? pub = null) => new(
        pub ?? SnapshotPublic(room),
        room.HostKey,
        room.Participants.Values
            .OrderBy(p => p.JoinedAt)
            .Select(p => new ParticipantDto(p.DeviceId, p.Name, p.Online, p.DeviceId == room.HostDeviceId, p.JoinedAt))
            .ToList(),
        room.Banned.Values.OrderBy(b => b.BannedAt).ToList());

    static double Mod(double a, double m) => ((a % m) + m) % m;

    static bool KeyEquals(string expected, string? given) =>
        given is not null && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(expected), Encoding.UTF8.GetBytes(given));
}

public sealed class RoomSweeper(RoomManager rooms, ILogger<RoomSweeper> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(5));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try { await rooms.SweepAsync(); }
            catch (Exception ex) { log.LogError(ex, "Room sweep failed"); }
        }
    }
}
