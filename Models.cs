namespace WheelApp;

public sealed class WheelItem
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public double Weight { get; set; } = 1;
    public string? Color { get; set; }
}

public sealed class RoomSettings
{
    public bool RemoveWinner { get; set; } = true;
    public bool HostOnlyMode { get; set; } = true;
    public bool SoundEnabled { get; set; } = true;
    public int MaxParticipants { get; set; } = 50;
    public bool ReserveHostSlot { get; set; } = true;
    public bool IsLocked { get; set; }

    public RoomSettings Clone() => (RoomSettings)MemberwiseClone();
}

public sealed class Participant
{
    public required string DeviceId { get; init; }
    public required string Name { get; set; }
    public string? ConnectionId { get; set; }
    public long JoinedAt { get; init; }
    /// <summary>Set when the connection drops; the slot is held until the reconnect grace period expires.</summary>
    public long? DisconnectedAt { get; set; }
    public bool Online => ConnectionId is not null;
}

public sealed class BannedDevice
{
    public required string DeviceId { get; init; }
    public required string Name { get; init; }
    public long BannedAt { get; init; }
}

public sealed class SpinState
{
    public long SpinId { get; set; }
    public bool IsSpinning { get; set; }
    public string? WinnerId { get; set; }
    public string? WinnerName { get; set; }
    public double FromRotation { get; set; }
    public double ToRotation { get; set; }
    /// <summary>Server unix time (ms) at which every device starts the animation.</summary>
    public long StartAt { get; set; }
    public int DurationMs { get; set; }
    public string? TriggeredBy { get; set; }

    public SpinState Clone() => (SpinState)MemberwiseClone();
}

public sealed record HistoryEntry(int Round, string WinnerName, string TriggeredBy, long Timestamp);

public sealed class Room
{
    public required string Id { get; init; }
    public required string AdminKey { get; init; }
    public required string HostKey { get; set; }

    /// <summary>Every read or write of the fields below happens while holding this lock.</summary>
    public object Gate { get; } = new();

    public string Theme { get; set; } = "classic";
    public RoomSettings Settings { get; set; } = new();
    public List<WheelItem> Items { get; set; } = [];
    public Dictionary<string, Participant> Participants { get; } = [];
    public Dictionary<string, string> TokenToDevice { get; } = [];
    public Dictionary<string, BannedDevice> Banned { get; } = [];
    public HashSet<string> AdminConnections { get; } = [];
    public string? HostDeviceId { get; set; }
    public SpinState Spin { get; set; } = new();
    public double Rotation { get; set; }
    public List<HistoryEntry> History { get; } = [];
    public long Version { get; set; }
    public long LastActivity { get; set; }
}

// ---------- DTOs sent to clients ----------

public sealed record ParticipantDto(string DeviceId, string Name, bool Online, bool IsHost, long JoinedAt);

public sealed record PublicState(
    long Version,
    string RoomId,
    string Theme,
    RoomSettings Settings,
    IReadOnlyList<WheelItem> Items,
    SpinState Spin,
    double Rotation,
    IReadOnlyList<HistoryEntry> History,
    int OnlineCount,
    string? HostDeviceId,
    string? HostName);

public sealed record AdminState(
    PublicState Room,
    string HostKey,
    IReadOnlyList<ParticipantDto> Participants,
    IReadOnlyList<BannedDevice> Banned);

public sealed record JoinResult(
    bool Ok,
    string? Error = null,
    string? Token = null,
    string? DeviceId = null,
    int OnlineCount = 0,
    int MaxParticipants = 0,
    PublicState? State = null);
